import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDataHealth } from "../../apps/api/src/dataHealth.js";
import { put as putDocument } from "../../apps/api/src/documents/store.js";
import { replaceDocumentLinks } from "../../apps/api/src/documents/match.js";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import { exportAll } from "../../apps/api/src/export.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import {
  blockers,
  planRollback,
  reverseBatch,
  type RollbackPlan,
} from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { share, unshare } from "../../apps/api/src/settlements.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { IMPORT_ROLLBACK_BLOCKER_REASONS } from "../../packages/contracts/src/http.js";
import {
  computeOpeningEffectDigest,
  loadTransactionSnapshotsWithDigests,
  recordBookingConfirmations,
} from "../../packages/core/src/importEffects.js";
import {
  createRollbackFlowController,
  type RollbackExecuteDto,
  type RollbackPlanDto,
} from "../../apps/web/src/features/rollbackController.js";
import {
  balance,
  type Ctx,
  detectTransfers,
  ForbiddenError,
  pairDetailed,
  type Scope,
  unpairTransfer,
} from "../../packages/core/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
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

async function collectAsyncIterable(
  iterable: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

// Minimal valid 1x1 lossless WebP (RIFF....WEBPVP8L...)
const MINIMAL_WEBP_BYTES = Buffer.from(
  "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
  "base64",
);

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

describe("M3v2-08 · Atomic rollback, confirmed safe subset, blocker matrix & concurrency guards", () => {
  const baseUrl = "http://localhost:3108";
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
    workspaceIdOverride?: string,
  ): Record<string, string> {
    return {
      origin: baseUrl,
      cookie: toCookieHeader(user.jar),
      "x-csrf-token": user.csrfToken,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      ...(workspaceIdOverride ? { "x-workspace-id": workspaceIdOverride } : {}),
    };
  }

  function readHeaders(
    user: AuthedUser,
    workspaceIdOverride?: string,
  ): Record<string, string> {
    return {
      cookie: toCookieHeader(user.jar),
      ...(workspaceIdOverride ? { "x-workspace-id": workspaceIdOverride } : {}),
    };
  }

  async function enableModules(
    user: AuthedUser,
    modules: readonly string[],
  ): Promise<void> {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(user, `mod-${crypto.randomUUID()}`),
      payload: { enabledModules: [...modules] },
    });
    expect(res.statusCode).toBe(200);
  }

  async function createAccount(
    user: AuthedUser,
    input: {
      readonly name: string;
      readonly currency?: string;
      readonly openingBalanceMinor?: string | null;
      readonly openingBalanceOn: string;
      readonly openingState?: "known" | "unknown";
      readonly visibility?: "shared" | "private";
    },
    workspaceIdOverride?: string,
  ): Promise<{ id: string; scopeId: string; revision: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(
        user,
        `acc-${crypto.randomUUID()}`,
        workspaceIdOverride,
      ),
      payload: {
        name: input.name,
        kind: "checking",
        currency: input.currency ?? "PLN",
        openingBalanceOn: input.openingBalanceOn,
        openingState: input.openingState ?? "known",
        ...(input.openingState === "unknown"
          ? {}
          : { openingBalanceMinor: input.openingBalanceMinor ?? "100000" }),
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

  async function createCategory(
    user: AuthedUser,
    input: {
      readonly name: string;
      readonly kind?: "expense" | "income" | "transfer";
      readonly visibility?: "shared" | "private";
    },
  ): Promise<{ id: string; name: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: writeHeaders(user, `cat-${crypto.randomUUID()}`),
      payload: {
        name: input.name,
        kind: input.kind ?? "expense",
        visibility: input.visibility ?? "shared",
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { category: { id: string; name: string } }).category;
  }

  async function postManualTx(
    user: AuthedUser,
    input: {
      readonly accountId: string;
      readonly bookedOn: string;
      readonly amountMinor: string;
      readonly payee: string;
      readonly title: string;
      readonly sourceId?: string | null;
      readonly categoryId?: string | null;
    },
  ): Promise<{ id: string; revision: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(user, `tx-${crypto.randomUUID()}`),
      payload: {
        accountId: input.accountId,
        bookedOn: input.bookedOn,
        amountMinor: input.amountMinor,
        payee: input.payee,
        title: input.title,
        ...(input.sourceId ? { sourceId: input.sourceId } : {}),
        ...(input.categoryId ? { categoryId: input.categoryId } : {}),
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { transaction: { id: string; revision: string } })
      .transaction;
  }

  async function previewAndCommitCsv(
    user: AuthedUser,
    accountId: string,
    rows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    >,
    opts: {
      readonly acceptOpeningChange?: boolean;
      readonly workspaceIdOverride?: string;
    } = {},
  ): Promise<{
    readonly batchId: string;
    readonly postedIds: string[];
    readonly duplicateIds: string[];
    readonly transferPairs: Array<{ id: string; status: string }>;
  }> {
    const csv = makeCustomCsv(rows);
    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user, undefined, opts.workspaceIdOverride),
      payload: {
        accountId,
        format: "csv",
        fileBase64: toBase64(csv),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as {
      status: string;
      batch: { id: string; revision: string; inputHash: string };
    };
    expect(previewBody.status).toBe("ready");

    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${previewBody.batch.id}/commit`,
      headers: writeHeaders(
        user,
        `commit-${crypto.randomUUID()}`,
        opts.workspaceIdOverride,
      ),
      payload: {
        revision: previewBody.batch.revision,
        inputHash: previewBody.batch.inputHash,
        ...(opts.acceptOpeningChange ? { acceptOpeningChange: true } : {}),
      },
    });
    expect(commitRes.statusCode).toBe(200);
    const commitBody = commitRes.json() as {
      batch: { id: string; status: string };
      postedIds: string[];
      duplicateIds: string[];
      transferPairs: Array<{ id: string; status: string }>;
    };
    expect(commitBody.batch.status).toBe("committed");
    return {
      batchId: commitBody.batch.id,
      postedIds: commitBody.postedIds,
      duplicateIds: commitBody.duplicateIds,
      transferPairs: commitBody.transferPairs,
    };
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

  it("rejects stale rollback preview after concurrent edit (409, voided = 0), then safe subset voids ONLY clean row, preserves duplicate, reverts independent backfill to null, and records privacy-safe journal/audit", async () => {
    const user = await signUpUser("ConcurrentEditSafe");
    const acc = await createAccount(user, {
      name: "Primary Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });

    // Pre-existing duplicate WITHOUT source_id (will receive independent source_backfill)
    const dupBackfillTx = await postManualTx(user, {
      accountId: acc.id,
      bookedOn: "2026-03-05",
      amountMinor: "-4500",
      payee: "Biedronka",
      title: "Sensitive Bank Description Secret 9981",
    });
    // Pre-existing duplicate WITH source_id (no backfill effect; lives untouched)
    const dupExistingSrcTx = await postManualTx(user, {
      accountId: acc.id,
      bookedOn: "2026-03-04",
      amountMinor: "-2000",
      payee: "Lidl",
      title: "Bread",
      sourceId: "PRE-EXISTING-SRC-1",
    });

    const committed = await previewAndCommitCsv(user, acc.id, [
      [
        "2026-03-05",
        "Biedronka",
        "Sensitive Bank Description Secret 9981",
        "-45.00",
        "PLN",
        "BACKFILL-SRC-1",
      ],
      ["2026-03-04", "Lidl", "Bread", "-20.00", "PLN", "PRE-EXISTING-SRC-1"],
      ["2026-03-06", "Orlen", "Clean Fuel Entry", "-150.00", "PLN", "NEW-CLEAN-1"],
      [
        "2026-03-07",
        "Empik",
        "Edited After Preview Entry",
        "-80.00",
        "PLN",
        "NEW-EDITED-1",
      ],
    ]);

    expect(committed.postedIds).toHaveLength(2);
    expect(committed.duplicateIds).toContain(dupBackfillTx.id);
    expect(committed.duplicateIds).toContain(dupExistingSrcTx.id);

    // Identify cleanTx and editedTx deterministically
    const txDetails = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          id: string;
          payee: string;
          revision: string;
        }>(
          `SELECT id, payee, revision::text AS revision
           FROM public.transactions
           WHERE id = ANY($1::uuid[])`,
          [committed.postedIds],
        );
        return res.rows;
      },
      { pool: appPool },
    );
    const cleanTx = txDetails.find((t) => t.payee === "Orlen")!;
    const editedTx = txDetails.find((t) => t.payee === "Empik")!;
    expect(cleanTx).toBeDefined();
    expect(editedTx).toBeDefined();

    // Session 1 previews rollback BEFORE Session 2 edits editedTx
    const preview1Res = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${committed.batchId}/rollback`,
      headers: readHeaders(user),
    });
    expect(preview1Res.statusCode).toBe(200);
    const preview1 = preview1Res.json() as {
      digest: string;
      safe: string[];
      blocked: Array<{ id: string; reason: string }>;
      canFullRollback: boolean;
    };
    expect(preview1.canFullRollback).toBe(true);
    expect(preview1.blocked).toEqual([]);
    expect(preview1.safe).toEqual(
      expect.arrayContaining([cleanTx.id, editedTx.id, dupBackfillTx.id]),
    );

    // Session 2 edits editedTx after preview1
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${editedTx.id}`,
      headers: writeHeaders(user, `edit-${crypto.randomUUID()}`),
      payload: {
        revision: editedTx.revision,
        title: "Updated manually by session 2",
      },
    });
    expect(patchRes.statusCode).toBe(200);

    // Session 1 tries full rollback with stale digest1 -> 409, 0 voided!
    const staleFullRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${committed.batchId}/rollback`,
      headers: writeHeaders(user, `stale-full-${crypto.randomUUID()}`),
      payload: {
        digest: preview1.digest,
        mode: "full",
      },
    });
    expect(staleFullRes.statusCode).toBe(409);

    // Session 1 also tries safe rollback with stale digest1 -> 409, 0 voided!
    const staleSafeRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${committed.batchId}/rollback`,
      headers: writeHeaders(user, `stale-safe-${crypto.randomUUID()}`),
      payload: {
        digest: preview1.digest,
        mode: "safe",
      },
    });
    expect(staleSafeRes.statusCode).toBe(409);

    const voidedAfterStale = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt
           FROM public.transactions
           WHERE account_id = $1::uuid AND status = 'voided'`,
          [acc.id],
        );
        return Number(res.rows[0]!.cnt);
      },
      { pool: appPool },
    );
    expect(voidedAfterStale).toBe(0);

    // Fresh preview2 reflects the edit -> editedTx blocked, cleanTx & dupBackfillTx safe
    const preview2Res = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${committed.batchId}/rollback`,
      headers: readHeaders(user),
    });
    expect(preview2Res.statusCode).toBe(200);
    const preview2 = preview2Res.json() as {
      digest: string;
      safe: string[];
      blocked: Array<{ id: string; reason: string }>;
      canFullRollback: boolean;
      canSafeRollback: boolean;
    };
    expect(preview2.digest).not.toBe(preview1.digest);
    expect(preview2.canFullRollback).toBe(false);
    expect(preview2.canSafeRollback).toBe(true);
    expect(preview2.safe).toEqual(
      expect.arrayContaining([cleanTx.id, dupBackfillTx.id]),
    );
    expect(preview2.safe).not.toContain(editedTx.id);
    expect(preview2.blocked).toEqual([
      expect.objectContaining({
        id: editedTx.id,
        reason: "TRANSACTION_MODIFIED",
      }),
    ]);

    // Attempting mode='full' even with fresh digest2 -> 409, 0 voided
    const blockedFullRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${committed.batchId}/rollback`,
      headers: writeHeaders(user, `blocked-full-${crypto.randomUUID()}`),
      payload: {
        digest: preview2.digest,
        mode: "full",
      },
    });
    expect(blockedFullRes.statusCode).toBe(409);

    // Separate confirmed safe rollback -> voids ONLY cleanTx, preserves editedTx & duplicates, reverts backfill to null!
    const safeRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${committed.batchId}/rollback`,
      headers: writeHeaders(user, `exec-safe-${crypto.randomUUID()}`),
      payload: {
        digest: preview2.digest,
        mode: "safe",
      },
    });
    expect(safeRes.statusCode).toBe(200);
    const safeBody = safeRes.json() as {
      batch: { status: string };
      mode: string;
      voidedIds: string[];
      revertedBackfillIds: string[];
      blocked: Array<{ id: string; reason: string }>;
      reasonCounts: Record<string, number>;
    };
    expect(safeBody.batch.status).toBe("partially_reversed");
    expect(safeBody.mode).toBe("safe");
    expect(safeBody.voidedIds).toEqual([cleanTx.id]);
    expect(safeBody.revertedBackfillIds).toEqual([dupBackfillTx.id]);
    expect(safeBody.blocked).toEqual([
      expect.objectContaining({
        id: editedTx.id,
        reason: "TRANSACTION_MODIFIED",
      }),
    ]);
    expect(safeBody.reasonCounts).toEqual({ TRANSACTION_MODIFIED: 1 });

    // Verify exact DB state
    const afterState = await withScope(
      user.ctx,
      async (tx) => {
        const txs = await tx.client.query<{
          id: string;
          status: string;
          voided_at: Date | null;
          source_id: string | null;
          fingerprint: string | null;
          title: string;
        }>(
          `SELECT id, status, voided_at, source_id, fingerprint, title
           FROM public.transactions
           WHERE id = ANY($1::uuid[])`,
          [[cleanTx.id, editedTx.id, dupBackfillTx.id, dupExistingSrcTx.id]],
        );
        const reversals = await tx.client.query<{
          id: string;
          actor_id: string;
          mode: string;
          digest: string;
          reversed_count: number;
          blocked_count: number;
          reason_counts: Record<string, number>;
        }>(
          `SELECT id, actor_id, mode, digest, reversed_count, blocked_count, reason_counts
           FROM public.import_reversals
           WHERE batch_id = $1::uuid`,
          [committed.batchId],
        );
        const revEffects = await tx.client.query<{
          effect_id: string;
          void_revision: string;
        }>(
          `SELECT re.effect_id, re.void_revision::text AS void_revision
           FROM public.reversal_effects re
           JOIN public.import_reversals r ON r.id = re.reversal_id
           WHERE r.batch_id = $1::uuid`,
          [committed.batchId],
        );
        return {
          txById: new Map(txs.rows.map((r) => [r.id, r])),
          reversals: reversals.rows,
          revEffects: revEffects.rows,
        };
      },
      { pool: appPool },
    );

    expect(afterState.txById.get(cleanTx.id)!.status).toBe("voided");
    expect(afterState.txById.get(cleanTx.id)!.voided_at).not.toBeNull();
    expect(afterState.txById.get(editedTx.id)!.status).toBe("posted");
    expect(afterState.txById.get(editedTx.id)!.title).toBe(
      "Updated manually by session 2",
    );
    // Duplicate lives AND independent backfill reverted to null
    expect(afterState.txById.get(dupBackfillTx.id)!.status).toBe("posted");
    expect(afterState.txById.get(dupBackfillTx.id)!.source_id).toBeNull();
    expect(afterState.txById.get(dupBackfillTx.id)!.fingerprint).toBeNull();
    // Pre-existing duplicate with own source_id untouched
    expect(afterState.txById.get(dupExistingSrcTx.id)!.status).toBe("posted");
    expect(afterState.txById.get(dupExistingSrcTx.id)!.source_id).toBe(
      "PRE-EXISTING-SRC-1",
    );

    expect(afterState.reversals).toHaveLength(1);
    expect(afterState.reversals[0]!.actor_id).toBe(user.userId);
    expect(afterState.reversals[0]!.mode).toBe("safe");
    expect(afterState.reversals[0]!.digest).toBe(preview2.digest);
    expect(afterState.reversals[0]!.reversed_count).toBe(2);
    expect(afterState.reversals[0]!.blocked_count).toBe(1);
    expect(afterState.reversals[0]!.reason_counts).toEqual({
      TRANSACTION_MODIFIED: 1,
    });
    expect(JSON.stringify(afterState.reversals[0])).not.toContain(
      "Sensitive Bank Description Secret 9981",
    );
    expect(afterState.revEffects).toHaveLength(2);

    // Verify audit event written without raw descriptions
    const auditRows = await adminPool.query<{
      actor_user_id: string | null;
      action: string;
      result: string;
    }>(
      `SELECT actor_user_id, action, result
       FROM public.audit_events
       WHERE actor_user_id = $1::uuid
         AND action = 'import.rollback'`,
      [user.userId],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(1);
    expect(auditRows.rows[0]!.result).toBe("success");

    // Subsequent preview considers ONLY unsettled effects (only editedTx remains blocked; safe is empty)
    const preview3Res = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${committed.batchId}/rollback`,
      headers: readHeaders(user),
    });
    expect(preview3Res.statusCode).toBe(200);
    const preview3 = preview3Res.json() as {
      safe: string[];
      blocked: Array<{ id: string; reason: string }>;
      canSafeRollback: boolean;
    };
    expect(preview3.safe).toEqual([]);
    expect(preview3.canSafeRollback).toBe(false);
    expect(preview3.blocked).toEqual([
      expect.objectContaining({
        id: editedTx.id,
        reason: "TRANSACTION_MODIFIED",
      }),
    ]);
  });

  it.each([
    { caseName: "confirmed", expectedReason: "CONFIRMED_TRANSFER_PAIR" },
    { caseName: "m2_share", expectedReason: "SHARED_SETTLEMENT" },
    { caseName: "split", expectedReason: "HAS_SPLITS" },
    { caseName: "tag", expectedReason: "HAS_TAGS" },
    { caseName: "document", expectedReason: "LINKED_DOCUMENT" },
    { caseName: "psd2", expectedReason: "EXTERNAL_BOOKING_CONFIRMATION" },
    { caseName: "installment", expectedReason: "LINKED_INSTALLMENT" },
    { caseName: "trade", expectedReason: "LINKED_TRADE" },
  ] as const)(
    "blocks protected entry for blocker kind '$caseName' ($expectedReason) in full mode, reports via blockers(), and voids ONLY clean entry in safe mode without cascades",
    async ({ caseName, expectedReason }) => {
      const user = await signUpUser(`Blocker${caseName}`);
      await enableModules(user, [
        "receipts_invoices",
        "investments_net_worth",
        "household",
      ]);

      const visibility = caseName === "m2_share" ? "private" : "shared";
      const acc = await createAccount(user, {
        name: `Acc ${caseName}`,
        openingBalanceOn: "2026-03-01",
        openingBalanceMinor: "500000",
        visibility,
      });

      const committed = await previewAndCommitCsv(user, acc.id, [
        ["2026-03-10", "CleanVendor", "Clean Row", "-10.00", "PLN", `CLN-${caseName}`],
        [
          "2026-03-11",
          "ProtectedVendor",
          "Protected Row",
          "-200.00",
          "PLN",
          `PRT-${caseName}`,
        ],
      ]);
      expect(committed.postedIds).toHaveLength(2);

      const rows = await withScope(
        user.ctx,
        async (tx) => {
          const res = await tx.client.query<{
            id: string;
            workspace_id: string;
            scope_id: string;
            owner_user_id: string;
            visibility: "private" | "shared";
            payee: string;
            revision: string;
          }>(
            `SELECT id, workspace_id, scope_id, owner_user_id, visibility, payee, revision::text AS revision
             FROM public.transactions
             WHERE id = ANY($1::uuid[])`,
            [committed.postedIds],
          );
          return res.rows;
        },
        { pool: appPool },
      );
      const cleanTx = rows.find((r) => r.payee === "CleanVendor")!;
      const protectedTx = rows.find((r) => r.payee === "ProtectedVendor")!;
      const txScope: Scope = {
        workspace_id: protectedTx.workspace_id,
        scope_id: protectedTx.scope_id,
        owner_user_id: protectedTx.owner_user_id,
        visibility: protectedTx.visibility,
      };

      // Attach the parameterized downstream blocker
      let otherLegId: string | null = null;
      if (caseName === "confirmed") {
        const acc2 = await createAccount(user, {
          name: "Counterparty Acc",
          openingBalanceOn: "2026-03-01",
          openingBalanceMinor: "100000",
          visibility: "shared",
        });
        const otherTx = await postManualTx(user, {
          accountId: acc2.id,
          bookedOn: "2026-03-11",
          amountMinor: "20000",
          payee: "Transfer In",
          title: "Counterpart",
        });
        otherLegId = otherTx.id;
        await withScope(
          user.ctx,
          (tx) => pairDetailed(tx, protectedTx.id, otherTx.id),
          { pool: appPool },
        );
      } else if (caseName === "m2_share") {
        await withScope(
          user.ctx,
          (tx) => share(tx, protectedTx.id, false, { keyring }),
          { pool: appPool },
        );
      } else if (caseName === "split") {
        const catA = await createCategory(user, { name: "SplitA" });
        const catB = await createCategory(user, { name: "SplitB" });
        const splitRes = await app.inject({
          method: "POST",
          url: `/api/v1/transactions/${protectedTx.id}/split`,
          headers: writeHeaders(user, `split-${crypto.randomUUID()}`),
          payload: {
            revision: protectedTx.revision,
            parts: [
              { categoryId: catA.id, amountMinor: "-12000" },
              { categoryId: catB.id, amountMinor: "-8000" },
            ],
          },
        });
        expect(splitRes.statusCode).toBe(200);
      } else if (caseName === "tag") {
        const tagRes = await app.inject({
          method: "POST",
          url: "/api/v1/tags",
          headers: writeHeaders(user, `tag-${crypto.randomUUID()}`),
          payload: { name: `Tag-${caseName}`, visibility: "shared" },
        });
        expect(tagRes.statusCode).toBe(201);
        const tagId = (tagRes.json() as { tag: { id: string } }).tag.id;
        const setTagsRes = await app.inject({
          method: "PUT",
          url: `/api/v1/transactions/${protectedTx.id}/tags`,
          headers: writeHeaders(user, `set-tags-${crypto.randomUUID()}`),
          payload: { tagIds: [tagId] },
        });
        expect(setTagsRes.statusCode).toBe(200);
      } else if (caseName === "document") {
        const docId = await withScope(
          user.ctx,
          async (tx) => {
            const { Readable } = await import("node:stream");
            const id = await putDocument(
              tx,
              txScope,
              Readable.from([MINIMAL_WEBP_BYTES]),
              {
                docType: "receipt",
                declaredFilename: "receipt.webp",
                declaredMime: "image/webp",
                originalFilename: "receipt.webp",
                currency: "PLN",
                totalMinor: "20000",
                uploadedByUserId: user.userId,
                keyring,
              },
            );
            await replaceDocumentLinks(tx, user.ctx, id, [
              { transactionId: protectedTx.id, allocatedMinor: 20000n },
            ]);
            return id;
          },
          { pool: appPool },
        );
        expect(docId).toBeTruthy();
      } else if (caseName === "psd2") {
        await withScope(
          user.ctx,
          (tx) =>
            recordBookingConfirmations(tx, {
              accountId: acc.id,
              batchId: null,
              source: "enable_banking",
              result: {
                accountId: acc.id,
                batchId: null,
                decisions: [
                  {
                    rowIndex: 0,
                    fingerprint: "a".repeat(64),
                    sourceId: "PSD2-CONF-1",
                    decision: "duplicate",
                    transactionId: protectedTx.id,
                    reason: "SOURCE_ID_MATCH",
                    conflictCandidateIds: [],
                  },
                ],
                postedIds: [],
                duplicateIds: [protectedTx.id],
                conflicts: [],
                transferPairs: [],
                effects: [],
              },
            }),
          { pool: appPool },
        );
      } else if (caseName === "installment") {
        const loanRes = await app.inject({
          method: "POST",
          url: "/api/v1/assets/loans",
          headers: writeHeaders(user, `loan-${crypto.randomUUID()}`),
          payload: {
            name: "Mortgage",
            loanKind: "mortgage",
            currency: "PLN",
            principalMinor: "1000000",
            currentBalanceMinor: "1000000",
            annualRateBps: 500,
            termMonths: 120,
            remainingMonths: 120,
            prepaymentMode: "shorten",
            startedOn: "2026-01-01",
            visibility: "shared",
          },
        });
        expect(loanRes.statusCode).toBe(201);
        const loanId = (loanRes.json() as { loan: { id: string } }).loan.id;
        const instRes = await app.inject({
          method: "POST",
          url: `/api/v1/assets/loans/${loanId}/installments`,
          headers: writeHeaders(user, `inst-${crypto.randomUUID()}`),
          payload: {
            paidOn: "2026-03-11",
            paymentMinor: "20000",
            linkedTransactionId: protectedTx.id,
          },
        });
        expect(instRes.statusCode).toBe(201);
      } else if (caseName === "trade") {
        const portRes = await app.inject({
          method: "POST",
          url: "/api/v1/portfolios",
          headers: writeHeaders(user, `port-${crypto.randomUUID()}`),
          payload: {
            name: "Main Broker",
            currency: "PLN",
            taxWrapper: "taxable",
            visibility: "shared",
          },
        });
        expect(portRes.statusCode).toBe(201);
        const portfolioId = (portRes.json() as { portfolio: { id: string } })
          .portfolio.id;
        const instRes = await app.inject({
          method: "POST",
          url: "/api/v1/instruments",
          headers: writeHeaders(user, `instr-${crypto.randomUUID()}`),
          payload: {
            symbol: "PKO",
            mic: "XWAR",
            name: "PKO BP",
            kind: "equity",
            currency: "PLN",
            scale: 4,
          },
        });
        expect([200, 201]).toContain(instRes.statusCode);
        const instrumentId = (
          instRes.json() as { instrument: { id: string } }
        ).instrument.id;
        const tradeRes = await app.inject({
          method: "POST",
          url: "/api/v1/trades",
          headers: writeHeaders(user, `trade-${crypto.randomUUID()}`),
          payload: {
            portfolioId,
            kind: "buy",
            instrumentId,
            occurredAt: "2026-03-11T10:00:00.000Z",
            taxDay: "2026-03-11",
            quantity: { atoms: "10000", scale: 4 },
            gross: { minor: "20000", currency: "PLN" },
            fee: { minor: "0", currency: "PLN" },
            settlementAccountId: acc.id,
            linkedTransactionId: protectedTx.id,
          },
        });
        expect(tradeRes.statusCode).toBe(201);
      }

      // 1. Direct blockers() check (including BOTH legs for confirmed transfer!)
      const checkIds = otherLegId
        ? [cleanTx.id, protectedTx.id, otherLegId]
        : [cleanTx.id, protectedTx.id];
      const detectedBlockers = await withScope(
        user.ctx,
        (tx) => blockers(tx, checkIds),
        { pool: appPool },
      );
      expect(detectedBlockers.get(cleanTx.id) ?? []).toEqual([]);
      expect(detectedBlockers.get(protectedTx.id) ?? []).toContain(
        expectedReason,
      );
      if (otherLegId) {
        expect(detectedBlockers.get(otherLegId) ?? []).toContain(
          "CONFIRMED_TRANSFER_PAIR",
        );
      }

      // 2. Rollback preview lists cleanTx safe and protectedTx blocked with expectedReason
      const planRes = await app.inject({
        method: "GET",
        url: `/api/v1/imports/${committed.batchId}/rollback`,
        headers: readHeaders(user),
      });
      expect(planRes.statusCode).toBe(200);
      const plan = planRes.json() as RollbackPlan & {
        canFullRollback: boolean;
        canSafeRollback: boolean;
      };
      expect(plan.canFullRollback).toBe(false);
      expect(plan.canSafeRollback).toBe(true);
      expect(plan.safe).toEqual([cleanTx.id]);
      expect(plan.blocked).toEqual([
        expect.objectContaining({
          id: protectedTx.id,
          reason: expectedReason,
        }),
      ]);

      // 3. Full rollback -> 409, 0 voided
      const fullRes = await app.inject({
        method: "POST",
        url: `/api/v1/imports/${committed.batchId}/rollback`,
        headers: writeHeaders(user, `full-${caseName}-${crypto.randomUUID()}`),
        payload: { digest: plan.digest, mode: "full" },
      });
      expect(fullRes.statusCode).toBe(409);

      // 4. Safe rollback -> 200, voids ONLY cleanTx, preserves protectedTx
      const safeRes = await app.inject({
        method: "POST",
        url: `/api/v1/imports/${committed.batchId}/rollback`,
        headers: writeHeaders(user, `safe-${caseName}-${crypto.randomUUID()}`),
        payload: { digest: plan.digest, mode: "safe" },
      });
      expect(safeRes.statusCode).toBe(200);

      const finalStatuses = await withScope(
        user.ctx,
        async (tx) => {
          const res = await tx.client.query<{ id: string; status: string }>(
            `SELECT id, status
             FROM public.transactions
             WHERE id = ANY($1::uuid[])`,
            [[cleanTx.id, protectedTx.id]],
          );
          return new Map(res.rows.map((r) => [r.id, r.status]));
        },
        { pool: appPool },
      );
      expect(finalStatuses.get(cleanTx.id)).toBe("voided");
      expect(finalStatuses.get(protectedTx.id)).toBe("posted");
    },
  );

  it("executes full atomic rollback of clean batch [10000n, -4200n] with reversible opening and batch proposal -> restores pre-import balance, budgets/alerts, Sankey, Forecasting, wealth generation, sets 'reversed', idempotent retry & export/restore round-trip", async () => {
    const user = await signUpUser("CleanFullRollback");
    await enableModules(user, [
      "budgets",
      "subscriptions_cards",
      "investments_net_worth",
    ]);

    const acc = await createAccount(user, {
      name: "Main PLN",
      openingBalanceOn: "2026-03-10",
      openingBalanceMinor: "50000",
    });
    const accOther = await createAccount(user, {
      name: "Savings PLN",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "20000",
    });

    // Seed outflow on accOther (-102.00 PLN) so incoming +100.00 PLN (10000n) creates a fee-bearing batch proposal
    await postManualTx(user, {
      accountId: accOther.id,
      bookedOn: "2026-03-05",
      amountMinor: "-10200",
      payee: "Own Transfer",
      title: "To Main PLN",
    });

    // Create expense category + rule + monthly budget (limit 4000n so -4200n crosses 100%)
    const foodCat = await createCategory(user, {
      name: "Groceries",
      kind: "expense",
    });
    const ruleRes = await app.inject({
      method: "POST",
      url: "/api/v1/rules",
      headers: writeHeaders(user, `rule-${crypto.randomUUID()}`),
      payload: {
        name: "Market Rule",
        priority: 10,
        filters: { payee: "market" },
        categoryId: foodCat.id,
        visibility: "shared",
      },
    });
    expect(ruleRes.statusCode).toBe(201);

    const budRes = await app.inject({
      method: "POST",
      url: "/api/v1/budgets",
      headers: writeHeaders(user, `bud-${crypto.randomUUID()}`),
      payload: {
        name: "March Groceries",
        periodKind: "monthly",
        limitMinor: "4000",
        rollover: false,
        startsOn: "2026-03-01",
        categoryIds: [foodCat.id],
        visibility: "shared",
      },
    });
    expect(budRes.statusCode).toBe(201);

    // Publish initial wealth generation covering 2026-03-01..2026-03-20
    const sharedScope = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE id = $1::uuid`,
          [acc.scopeId],
        );
        const r = res.rows[0]!;
        return {
          workspace_id: r.workspace_id,
          scope_id: r.id,
          owner_user_id: r.owner_user_id,
          visibility: r.visibility,
        } satisfies Scope;
      },
      { pool: appPool },
    );
    const run1Id = await backfill(
      user.ctx,
      sharedScope,
      "2026-03-01",
      "2026-03-20",
      { pool: appPool },
    );
    await publish(run1Id, { ctx: user.ctx, pool: appPool });

    // Capture pre-import snapshots
    const preBalance = await withScope(
      user.ctx,
      (tx) => balance(tx, acc.id, "2026-03-20"),
      { pool: appPool },
    );
    expect(preBalance.minor).toBe(50000n);

    const preCashflowRes = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?from=2026-03-01&to=2026-04-01&view=ours",
      headers: readHeaders(user),
    });
    expect(preCashflowRes.statusCode).toBe(200);
    const preCashflow = preCashflowRes.json() as {
      report: { income: string; expense: string };
    };

    const preForecastRes = await app.inject({
      method: "GET",
      url: "/api/v1/forecast?months=3&view=ours&asOf=2026-03-20",
      headers: readHeaders(user),
    });
    expect(preForecastRes.statusCode).toBe(200);
    const preForecast = preForecastRes.json() as {
      openingBalanceMinor: string;
    };

    const preWealthRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history?from=2026-03-01&to=2026-03-20&view=ours",
      headers: readHeaders(user),
    });
    expect(preWealthRes.statusCode).toBe(200);
    const preWealth = preWealthRes.json() as {
      days: Array<{ day: string; cashMinor: string; totalMinor: string }>;
      runs: Array<{ generation: string; isActive: boolean }>;
    };
    const preDay20Cash = preWealth.days.find(
      (d) => d.day === "2026-03-20",
    )!.cashMinor;

    // Commit clean batch [10000n (2026-03-05 -> rebases opening!), -4200n (2026-03-12 -> triggers budget alert!)]
    const committed = await previewAndCommitCsv(
      user,
      acc.id,
      [
        ["2026-03-05", "Own Transfer", "From Savings", "100.00", "PLN", "CLN-IN-1"],
        ["2026-03-12", "Market Fresh", "Weekly food", "-42.00", "PLN", "CLN-OUT-1"],
      ],
      { acceptOpeningChange: true },
    );
    expect(committed.postedIds).toHaveLength(2);
    expect(committed.transferPairs).toHaveLength(1);
    expect(committed.transferPairs[0]!.status).toBe("proposed");

    // Persist budget threshold alert (80% & 100%)
    const evalBudRes = await app.inject({
      method: "POST",
      url: "/api/v1/budgets/evaluate",
      headers: writeHeaders(user, `eval-bud-${crypto.randomUUID()}`),
      payload: { view: "ours", date: "2026-03-15" },
    });
    expect(evalBudRes.statusCode).toBe(200);
    expect(
      (evalBudRes.json() as { alerts: unknown[] }).alerts.length,
    ).toBeGreaterThanOrEqual(1);

    // Preview rollback -> completely clean
    const planRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${committed.batchId}/rollback`,
      headers: readHeaders(user),
    });
    expect(planRes.statusCode).toBe(200);
    const plan = planRes.json() as {
      digest: string;
      safe: string[];
      blocked: Array<{ id: string; reason: string }>;
      canFullRollback: boolean;
    };
    expect(plan.canFullRollback).toBe(true);
    expect(plan.blocked).toEqual([]);
    // 2 created txs + 1 batch proposal + 1 opening effect = 4 safe items
    expect(plan.safe).toHaveLength(4);

    // Execute full atomic rollback
    const idemKey = `full-clean-${crypto.randomUUID()}`;
    const rollbackRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${committed.batchId}/rollback`,
      headers: writeHeaders(user, idemKey),
      payload: { digest: plan.digest, mode: "full" },
    });
    expect(rollbackRes.statusCode).toBe(200);
    const rollbackBody = rollbackRes.json() as {
      batch: { status: string; revision: string };
      voidedIds: string[];
      rejectedProposalIds: string[];
      revertedOpening: boolean;
      reversalId: string;
    };
    expect(rollbackBody.batch.status).toBe("reversed");
    expect(rollbackBody.voidedIds).toHaveLength(2);
    expect(rollbackBody.rejectedProposalIds).toEqual([
      committed.transferPairs[0]!.id,
    ]);
    expect(rollbackBody.revertedOpening).toBe(true);

    // Verify ALL projections match exact pre-import state!
    const postBalance = await withScope(
      user.ctx,
      (tx) => balance(tx, acc.id, "2026-03-20"),
      { pool: appPool },
    );
    expect(postBalance.minor).toBe(50000n);

    const accAfter = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          opening_state: string;
          opening_balance_minor: string;
          opening_balance_on: string;
          revision: string;
        }>(
          `SELECT opening_state, opening_balance_minor::text AS opening_balance_minor,
                  opening_balance_on::text AS opening_balance_on, revision::text AS revision
           FROM public.accounts
           WHERE id = $1::uuid`,
          [acc.id],
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
    expect(accAfter.opening_state).toBe("known");
    expect(accAfter.opening_balance_minor).toBe("50000");
    expect(String(accAfter.opening_balance_on).slice(0, 10)).toBe("2026-03-10");

    // Budgets & alerts updated (spent = 0, stale alerts cleared)
    const postBudRes = await app.inject({
      method: "GET",
      url: "/api/v1/budgets?view=ours&date=2026-03-15",
      headers: readHeaders(user),
    });
    expect(postBudRes.statusCode).toBe(200);
    const postBud = postBudRes.json() as {
      budgets: Array<{ spentMinor: string }>;
      alerts: unknown[];
    };
    expect(postBud.budgets[0]!.spentMinor).toBe("0");
    expect(postBud.alerts).toEqual([]);

    // Sankey / cashflow report reverted
    const postCashflowRes = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?from=2026-03-01&to=2026-04-01&view=ours",
      headers: readHeaders(user),
    });
    expect(postCashflowRes.statusCode).toBe(200);
    const postCashflow = postCashflowRes.json() as {
      report: { income: string; expense: string };
    };
    expect(postCashflow.report.income).toBe(preCashflow.report.income);
    expect(postCashflow.report.expense).toBe(preCashflow.report.expense);

    // Forecast opening balance reverted
    const postForecastRes = await app.inject({
      method: "GET",
      url: "/api/v1/forecast?months=3&view=ours&asOf=2026-03-20",
      headers: readHeaders(user),
    });
    expect(postForecastRes.statusCode).toBe(200);
    expect(
      (postForecastRes.json() as { openingBalanceMinor: string })
        .openingBalanceMinor,
    ).toBe(preForecast.openingBalanceMinor);

    // Wealth generation republished from earliest dirty day with pre-import cash
    const postWealthRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history?from=2026-03-01&to=2026-03-20&view=ours",
      headers: readHeaders(user),
    });
    expect(postWealthRes.statusCode).toBe(200);
    const postWealth = postWealthRes.json() as {
      days: Array<{ day: string; cashMinor: string; totalMinor: string }>;
      runs: Array<{ generation: string; isActive: boolean }>;
    };
    const activeRun = postWealth.runs.find((r) => r.isActive)!;
    expect(Number(activeRun.generation)).toBeGreaterThan(1);
    expect(postWealth.days.find((d) => d.day === "2026-03-20")!.cashMinor).toBe(
      preDay20Cash,
    );

    // Retry 1: Idempotency-Key HTTP replay returns identical result with zero extra DB changes
    const replayRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${committed.batchId}/rollback`,
      headers: writeHeaders(user, idemKey),
      payload: { digest: plan.digest, mode: "full" },
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json()).toEqual(rollbackBody);

    // Retry 2: Direct reverseBatch() retry with same digest produces zero extra changes
    const directRetry = await withScope(
      user.ctx,
      (tx) => reverseBatch(tx, user.ctx, committed.batchId, plan.digest, "full"),
      { pool: appPool },
    );
    expect(directRetry.digest).toBe(plan.digest);

    const postRetryCounts = await withScope(
      user.ctx,
      async (tx) => {
        const revCnt = await tx.client.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.import_reversals WHERE batch_id = $1::uuid`,
          [committed.batchId],
        );
        const accRev = await tx.client.query<{ revision: string }>(
          `SELECT revision::text AS revision FROM public.accounts WHERE id = $1::uuid`,
          [acc.id],
        );
        const batchRev = await tx.client.query<{ revision: string }>(
          `SELECT revision::text AS revision FROM public.import_batches WHERE id = $1::uuid`,
          [committed.batchId],
        );
        return {
          reversalRows: Number(revCnt.rows[0]!.cnt),
          accountRevision: accRev.rows[0]!.revision,
          batchRevision: batchRev.rows[0]!.revision,
        };
      },
      { pool: appPool },
    );
    expect(postRetryCounts.reversalRows).toBe(1);
    expect(postRetryCounts.accountRevision).toBe(accAfter.revision);
    expect(postRetryCounts.batchRevision).toBe(rollbackBody.batch.revision);

    // Export + Restore round-trip preserves voided transactions, rejected proposal, import_reversals & reversal_effects!
    const archiveBytes = await collectAsyncIterable(
      exportAll(user.ctx, {
        view: "all",
        pool: appPool,
        bootstrapDb: bootstrapPool,
        keyring,
      }),
    );
    const targetUser = await signUpUser("RollbackRestoreTarget");
    const restorePlan = await planRestore(targetUser.ctx, archiveBytes, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includeShared: true,
    });
    expect(restorePlan.counts.import_reversals).toBe(1);
    expect(restorePlan.counts.reversal_effects).toBe(4);
    await withScope(
      targetUser.ctx,
      (tx) =>
        restoreArchive(tx, targetUser.ctx, archiveBytes, restorePlan.digest, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          includeShared: true,
          keyring,
        }),
      { pool: appPool },
    );

    const restoredCounts = await withScope(
      targetUser.ctx,
      async (tx) => {
        const rev = await tx.client.query<{ cnt: string }>(
          "SELECT count(*)::text AS cnt FROM public.import_reversals",
        );
        const re = await tx.client.query<{ cnt: string }>(
          "SELECT count(*)::text AS cnt FROM public.reversal_effects",
        );
        const voided = await tx.client.query<{ cnt: string }>(
          "SELECT count(*)::text AS cnt FROM public.transactions WHERE status = 'voided'",
        );
        return {
          reversals: Number(rev.rows[0]!.cnt),
          reversalEffects: Number(re.rows[0]!.cnt),
          voidedTxs: Number(voided.rows[0]!.cnt),
        };
      },
      { pool: appPool },
    );
    expect(restoredCounts).toEqual({
      reversals: 1,
      reversalEffects: 4,
      voidedTxs: 2,
    });
  });

  it("blocks dependent opening balance when any entry in batch is retained, and NEVER voids any row on legacy batch without import_effects provenance", async () => {
    const user = await signUpUser("OpeningAndLegacy");
    const acc = await createAccount(user, {
      name: "Rebase Acc",
      openingBalanceOn: "2026-03-10",
      openingBalanceMinor: "100000",
    });

    // Commit 2 rows including an earlier date (2026-03-05) that rebases opening_balance_on -> 2026-03-05
    const committed = await previewAndCommitCsv(
      user,
      acc.id,
      [
        ["2026-03-05", "EarlyVendor", "Early row", "-30.00", "PLN", "EARLY-1"],
        ["2026-03-12", "LaterVendor", "Later row", "-20.00", "PLN", "LATER-1"],
      ],
      { acceptOpeningChange: true },
    );

    const txs = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          id: string;
          payee: string;
          revision: string;
        }>(
          `SELECT id, payee, revision::text AS revision
           FROM public.transactions
           WHERE id = ANY($1::uuid[])`,
          [committed.postedIds],
        );
        return res.rows;
      },
      { pool: appPool },
    );
    const earlyTx = txs.find((t) => t.payee === "EarlyVendor")!;
    const laterTx = txs.find((t) => t.payee === "LaterVendor")!;

    // Edit earlyTx -> retained entry makes opening reversal unsafe!
    const editRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${earlyTx.id}`,
      headers: writeHeaders(user, `edit-early-${crypto.randomUUID()}`),
      payload: { revision: earlyTx.revision, title: "Kept entry" },
    });
    expect(editRes.statusCode).toBe(200);

    const plan = await withScope(
      user.ctx,
      (tx) => planRollback(tx, committed.batchId),
      { pool: appPool },
    );
    expect(plan.safe).toEqual([laterTx.id]);
    expect(plan.blocked).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: earlyTx.id,
          reason: "TRANSACTION_MODIFIED",
        }),
        expect.objectContaining({
          id: acc.id,
          reason: "OPENING_DEPENDENT_ON_RETAINED",
        }),
      ]),
    );

    // Safe rollback voids ONLY laterTx and keeps opening on 2026-03-05
    await withScope(
      user.ctx,
      (tx) => reverseBatch(tx, user.ctx, committed.batchId, plan.digest, "safe"),
      { pool: appPool },
    );
    const accCheck = await withScope(
      user.ctx,
      async (tx) => {
        const r = await tx.client.query<{ opening_balance_on: string }>(
          "SELECT opening_balance_on::text AS opening_balance_on FROM public.accounts WHERE id = $1::uuid",
          [acc.id],
        );
        return String(r.rows[0]!.opening_balance_on).slice(0, 10);
      },
      { pool: appPool },
    );
    expect(accCheck).toBe("2026-03-05");

    // Legacy batch with ZERO import_effects rows -> MUST NEVER void any row!
    const legacyTx = await postManualTx(user, {
      accountId: acc.id,
      bookedOn: "2026-03-14",
      amountMinor: "-5000",
      payee: "LegacyShop",
      title: "Historical M1 import",
    });
    const legacyBatchId = await withScope(
      user.ctx,
      async (tx) => {
        const scopeRes = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: string;
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility
           FROM public.accounts WHERE id = $1::uuid`,
          [acc.id],
        );
        const s = scopeRes.rows[0]!;
        const bRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, format, input_hash, status, row_count, expires_at, committed_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, 'csv', $6::text, 'committed', 1, now() + interval '1 hour', now()
           )
           RETURNING id`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            acc.id,
            "b".repeat(64),
          ],
        );
        const bId = bRes.rows[0]!.id;
        await tx.client.query(
          `INSERT INTO public.import_rows (
             workspace_id, scope_id, owner_user_id, visibility,
             batch_id, row_index, booked_on, amount_minor, currency,
             payee, title, fingerprint, decision, transaction_id
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, 0, '2026-03-14', -5000, 'PLN',
             'LegacyShop', 'Historical M1 import', $6::text, 'import', $7::uuid
           )`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            bId,
            "c".repeat(64),
            legacyTx.id,
          ],
        );
        return bId;
      },
      { pool: appPool },
    );

    const legacyPlanRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${legacyBatchId}/rollback`,
      headers: readHeaders(user),
    });
    expect(legacyPlanRes.statusCode).toBe(200);
    const legacyPlan = legacyPlanRes.json() as {
      digest: string;
      safe: string[];
      blocked: Array<{ id: string; reason: string }>;
      legacyWithoutProvenance: boolean;
    };
    expect(legacyPlan.legacyWithoutProvenance).toBe(true);
    expect(legacyPlan.safe).toEqual([]);
    expect(legacyPlan.blocked).toEqual([
      expect.objectContaining({
        id: legacyBatchId,
        reason: "LEGACY_NO_PROVENANCE",
      }),
    ]);

    const legacyFullRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${legacyBatchId}/rollback`,
      headers: writeHeaders(user, `leg-full-${crypto.randomUUID()}`),
      payload: { digest: legacyPlan.digest, mode: "full" },
    });
    expect(legacyFullRes.statusCode).toBe(409);

    const legacySafeRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${legacyBatchId}/rollback`,
      headers: writeHeaders(user, `leg-safe-${crypto.randomUUID()}`),
      payload: { digest: legacyPlan.digest, mode: "safe" },
    });
    expect(legacySafeRes.statusCode).toBe(409);

    // Verify legacyTx was NEVER voided
    const legacyStatus = await withScope(
      user.ctx,
      async (tx) => {
        const r = await tx.client.query<{ status: string }>(
          "SELECT status FROM public.transactions WHERE id = $1::uuid",
          [legacyTx.id],
        );
        return r.rows[0]!.status;
      },
      { pool: appPool },
    );
    expect(legacyStatus).toBe("posted");
  });

  it("requires a fresh preview digest after explicit unpairing or unsharing while preserving all remaining blockers", async () => {
    const user = await signUpUser("UnpairUnshareFresh");
    await enableModules(user, ["household"]);

    // Part A: Unpair requires fresh preview & keeps remaining tag blocker
    const accA = await createAccount(user, {
      name: "Shared A",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });
    const accB = await createAccount(user, {
      name: "Shared B",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });
    const counterA = await postManualTx(user, {
      accountId: accB.id,
      bookedOn: "2026-03-10",
      amountMinor: "5000",
      payee: "Inflow1",
      title: "Match1",
    });
    const counterB = await postManualTx(user, {
      accountId: accB.id,
      bookedOn: "2026-03-11",
      amountMinor: "6000",
      payee: "Inflow2",
      title: "Match2",
    });

    const batchA = await previewAndCommitCsv(user, accA.id, [
      ["2026-03-10", "Out1", "PairOnly", "-50.00", "PLN", "UNP-1"],
      ["2026-03-11", "Out2", "PairAndTag", "-60.00", "PLN", "UNP-2"],
    ]);
    const rowsA = await withScope(
      user.ctx,
      async (tx) => {
        const r = await tx.client.query<{ id: string; payee: string }>(
          "SELECT id, payee FROM public.transactions WHERE id = ANY($1::uuid[])",
          [batchA.postedIds],
        );
        return r.rows;
      },
      { pool: appPool },
    );
    const pairOnlyTx = rowsA.find((r) => r.payee === "Out1")!;
    const pairAndTagTx = rowsA.find((r) => r.payee === "Out2")!;

    const tagRes = await app.inject({
      method: "POST",
      url: "/api/v1/tags",
      headers: writeHeaders(user, `tag-unp-${crypto.randomUUID()}`),
      payload: { name: "KeepMe", visibility: "shared" },
    });
    expect(tagRes.statusCode).toBe(201);
    const tagId = (tagRes.json() as { tag: { id: string } }).tag.id;

    const { p1, p2 } = await withScope(
      user.ctx,
      async (tx) => {
        const pair1 = await pairDetailed(tx, pairOnlyTx.id, counterA.id);
        const pair2 = await pairDetailed(tx, pairAndTagTx.id, counterB.id);
        return { p1: pair1, p2: pair2 };
      },
      { pool: appPool },
    );
    const setTagARes = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${pairAndTagTx.id}/tags`,
      headers: writeHeaders(user, `set-tag-a-${crypto.randomUUID()}`),
      payload: { tagIds: [tagId] },
    });
    expect(setTagARes.statusCode).toBe(200);

    const beforeUnpairRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${batchA.batchId}/rollback`,
      headers: readHeaders(user),
    });
    const beforeUnpair = beforeUnpairRes.json() as {
      digest: string;
      safe: string[];
      blocked: Array<{ id: string; reason: string }>;
    };
    expect(beforeUnpair.safe).toEqual([]);
    expect(beforeUnpair.blocked).toHaveLength(2);

    // Explicitly unpair both
    await withScope(
      user.ctx,
      async (tx) => {
        await unpairTransfer(tx, p1.id);
        await unpairTransfer(tx, p2.id);
      },
      { pool: appPool },
    );

    // Stale digest MUST be rejected (409)
    const staleAfterUnpair = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${batchA.batchId}/rollback`,
      headers: writeHeaders(user, `stale-unp-${crypto.randomUUID()}`),
      payload: { digest: beforeUnpair.digest, mode: "safe" },
    });
    expect(staleAfterUnpair.statusCode).toBe(409);

    // Fresh preview -> pairOnlyTx is now safe, while pairAndTagTx REMAINS blocked by HAS_TAGS!
    const afterUnpairRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${batchA.batchId}/rollback`,
      headers: readHeaders(user),
    });
    const afterUnpair = afterUnpairRes.json() as {
      digest: string;
      safe: string[];
      blocked: Array<{ id: string; reason: string }>;
    };
    expect(afterUnpair.digest).not.toBe(beforeUnpair.digest);
    expect(afterUnpair.safe).toEqual([pairOnlyTx.id]);
    expect(afterUnpair.blocked).toEqual([
      expect.objectContaining({ id: pairAndTagTx.id, reason: "HAS_TAGS" }),
    ]);

    // Part B: Unshare M2 settlement requires fresh preview & keeps remaining tag blocker
    const privAcc = await createAccount(user, {
      name: "Private M2 Acc",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
      visibility: "private",
    });
    const batchPriv = await previewAndCommitCsv(user, privAcc.id, [
      ["2026-03-10", "ShareOnly", "Dinner", "-70.00", "PLN", "SHR-1"],
      ["2026-03-11", "ShareAndTag", "Concert", "-90.00", "PLN", "SHR-2"],
    ]);
    const rowsPriv = await withScope(
      user.ctx,
      async (tx) => {
        const r = await tx.client.query<{ id: string; payee: string }>(
          "SELECT id, payee FROM public.transactions WHERE id = ANY($1::uuid[])",
          [batchPriv.postedIds],
        );
        return r.rows;
      },
      { pool: appPool },
    );
    const shareOnlyTx = rowsPriv.find((r) => r.payee === "ShareOnly")!;
    const shareAndTagTx = rowsPriv.find((r) => r.payee === "ShareAndTag")!;

    const privTagRes = await app.inject({
      method: "POST",
      url: "/api/v1/tags",
      headers: writeHeaders(user, `tag-priv-${crypto.randomUUID()}`),
      payload: { name: "PrivTag", visibility: "private" },
    });
    expect(privTagRes.statusCode).toBe(201);
    const privTagId = (privTagRes.json() as { tag: { id: string } }).tag.id;

    const { s1, s2 } = await withScope(
      user.ctx,
      async (tx) => {
        const share1 = await share(tx, shareOnlyTx.id, false, { keyring });
        const share2 = await share(tx, shareAndTagTx.id, false, { keyring });
        return { s1: share1, s2: share2 };
      },
      { pool: appPool },
    );
    const setPrivTagRes = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${shareAndTagTx.id}/tags`,
      headers: writeHeaders(user, `set-priv-tag-${crypto.randomUUID()}`),
      payload: { tagIds: [privTagId] },
    });
    expect(setPrivTagRes.statusCode).toBe(200);

    const beforeUnshareRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${batchPriv.batchId}/rollback`,
      headers: readHeaders(user),
    });
    const beforeUnshare = beforeUnshareRes.json() as {
      digest: string;
      safe: string[];
      blocked: Array<{ id: string; reason: string }>;
    };
    expect(beforeUnshare.safe).toEqual([]);
    expect(beforeUnshare.blocked).toHaveLength(2);

    // Explicitly revoke both shared settlements
    await withScope(
      user.ctx,
      async (tx) => {
        await unshare(tx, s1);
        await unshare(tx, s2);
      },
      { pool: appPool },
    );

    // Stale digest rejected -> 409
    const staleAfterUnshare = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${batchPriv.batchId}/rollback`,
      headers: writeHeaders(user, `stale-unsh-${crypto.randomUUID()}`),
      payload: { digest: beforeUnshare.digest, mode: "safe" },
    });
    expect(staleAfterUnshare.statusCode).toBe(409);

    // Fresh preview -> shareOnlyTx safe, shareAndTagTx STILL blocked by HAS_TAGS
    const afterUnshareRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${batchPriv.batchId}/rollback`,
      headers: readHeaders(user),
    });
    const afterUnshare = afterUnshareRes.json() as {
      digest: string;
      safe: string[];
      blocked: Array<{ id: string; reason: string }>;
    };
    expect(afterUnshare.digest).not.toBe(beforeUnshare.digest);
    expect(afterUnshare.safe).toEqual([shareOnlyTx.id]);
    expect(afterUnshare.blocked).toEqual([
      expect.objectContaining({ id: shareAndTagTx.id, reason: "HAS_TAGS" }),
    ]);
  });

  it("handles concurrent transfer pairing without deadlock, blocks racing document link insert at DB level (23514), and denies rollback after role revocation/demotion (403)", async () => {
    const owner = await signUpUser("ConcurrencyOwner");
    await enableModules(owner, ["receipts_invoices"]);

    // Part A: Concurrent transfer pairing vs rollback -> ZERO deadlocks (40P01), strictly mutually exclusive
    const acc1 = await createAccount(owner, {
      name: "Race Acc 1",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });
    const acc2 = await createAccount(owner, {
      name: "Race Acc 2",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });

    for (let round = 0; round < 3; round += 1) {
      const counter = await postManualTx(owner, {
        accountId: acc2.id,
        bookedOn: `2026-03-${String(10 + round).padStart(2, "0")}`,
        amountMinor: "7500",
        payee: `RaceCounter${round}`,
        title: "Counterpart",
      });
      const batch = await previewAndCommitCsv(owner, acc1.id, [
        [
          `2026-03-${String(10 + round).padStart(2, "0")}`,
          `RaceOut${round}`,
          "Transfer candidate",
          "-75.00",
          "PLN",
          `RACE-SRC-${round}`,
        ],
      ]);
      const txId = batch.postedIds[0]!;
      const planRes = await app.inject({
        method: "GET",
        url: `/api/v1/imports/${batch.batchId}/rollback`,
        headers: readHeaders(owner),
      });
      const digest = (planRes.json() as { digest: string }).digest;

      const [rbOutcome, pairOutcome] = await Promise.allSettled([
        withScope(
          owner.ctx,
          (tx) => reverseBatch(tx, owner.ctx, batch.batchId, digest, "full"),
          { pool: appPool },
        ),
        withScope(
          owner.ctx,
          (tx) => pairDetailed(tx, txId, counter.id),
          { pool: appPool },
        ),
      ]);

      // Neither may fail with PostgreSQL deadlock (40P01)
      for (const outcome of [rbOutcome, pairOutcome]) {
        if (outcome.status === "rejected") {
          expect((outcome.reason as { code?: string })?.code).not.toBe("40P01");
        }
      }

      // Strictly mutually exclusive: exactly one succeeded and one conflicted
      expect(
        (rbOutcome.status === "fulfilled" && pairOutcome.status === "rejected") ||
          (rbOutcome.status === "rejected" && pairOutcome.status === "fulfilled"),
      ).toBe(true);

      const postRace = await withScope(
        owner.ctx,
        async (tx) => {
          const txRow = await tx.client.query<{ status: string }>(
            "SELECT status FROM public.transactions WHERE id = $1::uuid",
            [txId],
          );
          const pairRows = await tx.client.query<{ id: string }>(
            `SELECT id FROM public.transfer_pairs
             WHERE status = 'confirmed'
               AND (left_transaction_id = $1::uuid OR right_transaction_id = $1::uuid)`,
            [txId],
          );
          return {
            status: txRow.rows[0]!.status,
            confirmedPairs: pairRows.rows.length,
          };
        },
        { pool: appPool },
      );

      if (rbOutcome.status === "fulfilled") {
        expect(postRace.status).toBe("voided");
        expect(postRace.confirmedPairs).toBe(0);
      } else {
        expect(postRace.status).toBe("posted");
        expect(postRace.confirmedPairs).toBe(1);
      }
    }

    // Part B: DB-level locked posted check prevents document link insert after rollback begins
    const docRaceBatch = await previewAndCommitCsv(owner, acc1.id, [
      ["2026-03-18", "DocRaceShop", "Item", "-33.00", "PLN", "DOC-RACE-1"],
    ]);
    const docRaceTxId = docRaceBatch.postedIds[0]!;
    const docRacePlan = await withScope(
      owner.ctx,
      (tx) => planRollback(tx, docRaceBatch.batchId),
      { pool: appPool },
    );

    const { docId, txScope } = await withScope(
      owner.ctx,
      async (tx) => {
        const sRes = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: "shared";
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility
           FROM public.transactions WHERE id = $1::uuid`,
          [docRaceTxId],
        );
        const s = sRes.rows[0]!;
        const scopeObj: Scope = {
          workspace_id: s.workspace_id,
          scope_id: s.scope_id,
          owner_user_id: s.owner_user_id,
          visibility: s.visibility,
        };
        const { Readable } = await import("node:stream");
        const id = await putDocument(
          tx,
          scopeObj,
          Readable.from([MINIMAL_WEBP_BYTES]),
          {
            docType: "receipt",
            declaredFilename: "race.webp",
            declaredMime: "image/webp",
            originalFilename: "race.webp",
            currency: "PLN",
            totalMinor: "3300",
            uploadedByUserId: owner.userId,
            keyring,
          },
        );
        return { docId: id, txScope: scopeObj };
      },
      { pool: appPool },
    );

    let markRollbackVoided!: () => void;
    const rollbackVoided = new Promise<void>((resolve) => {
      markRollbackVoided = resolve;
    });
    let allowCommit!: () => void;
    const readyToCommit = new Promise<void>((resolve) => {
      allowCommit = resolve;
    });

    const tx1Promise = withScope(
      owner.ctx,
      async (tx) => {
        await reverseBatch(
          tx,
          owner.ctx,
          docRaceBatch.batchId,
          docRacePlan.digest,
          "full",
        );
        markRollbackVoided();
        await readyToCommit;
      },
      { pool: appPool },
    );

    await rollbackVoided;

    // Launch raw SQL insert into document_transaction_links while tx1 holds FOR UPDATE on voided tx
    let tx2SettledEarly = false;
    const tx2Promise = withScope(
      owner.ctx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.document_transaction_links (
             workspace_id, scope_id, owner_user_id, visibility,
             document_id, transaction_id, allocated_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid, 3300)`,
          [
            txScope.workspace_id,
            txScope.scope_id,
            txScope.owner_user_id,
            txScope.visibility,
            docId,
            docRaceTxId,
          ],
        );
      },
      { pool: appPool },
    ).finally(() => {
      tx2SettledEarly = true;
    });

    // Brief yield to confirm tx2 is genuinely blocked on the DB row lock until tx1 commits
    await new Promise((r) => setTimeout(r, 80));
    expect(tx2SettledEarly).toBe(false);

    allowCommit();
    await tx1Promise;
    await expect(tx2Promise).rejects.toMatchObject({ code: "23514" });

    // Part C: Revoked role / demotion to viewer denied (403) with 0 voided
    const member = await signUpUser("DemotedMember");
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
       VALUES ($1::uuid, $2::uuid, 'member', 'active', 1)`,
      [owner.workspaceId, member.userId],
    );
    await adminPool.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'private')`,
      [owner.workspaceId, member.userId],
    );

    const memberBatch = await previewAndCommitCsv(
      member,
      acc1.id,
      [["2026-03-19", "MemberShop", "Item", "-15.00", "PLN", "MEM-1"]],
      { workspaceIdOverride: owner.workspaceId },
    );
    const memberPlanRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${memberBatch.batchId}/rollback`,
      headers: readHeaders(member, owner.workspaceId),
    });
    expect(memberPlanRes.statusCode).toBe(200);
    const memberDigest = (memberPlanRes.json() as { digest: string }).digest;

    // Demote member to viewer (epoch++)
    await adminPool.query(
      `UPDATE public.memberships
       SET role = 'viewer', epoch = epoch + 1
       WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
      [owner.workspaceId, member.userId],
    );

    // HTTP rollback by demoted viewer -> 403
    const demotedHttpRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${memberBatch.batchId}/rollback`,
      headers: writeHeaders(
        member,
        `demoted-${crypto.randomUUID()}`,
        owner.workspaceId,
      ),
      payload: { digest: memberDigest, mode: "full" },
    });
    expect(demotedHttpRes.statusCode).toBe(403);

    // Direct reverseBatch under stale member ctx -> ForbiddenError
    const staleMemberCtx: Ctx = {
      workspace_id: owner.workspaceId,
      user_id: member.userId,
      role: "member",
    };
    await expect(
      withScope(
        staleMemberCtx,
        (tx) =>
          reverseBatch(
            tx,
            staleMemberCtx,
            memberBatch.batchId,
            memberDigest,
            "full",
          ),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Revoke membership completely -> HTTP 403
    await adminPool.query(
      `UPDATE public.memberships
       SET status = 'revoked', epoch = epoch + 1
       WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
      [owner.workspaceId, member.userId],
    );
    const revokedHttpRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${memberBatch.batchId}/rollback`,
      headers: writeHeaders(
        member,
        `revoked-${crypto.randomUUID()}`,
        owner.workspaceId,
      ),
      payload: { digest: memberDigest, mode: "full" },
    });
    expect(revokedHttpRes.statusCode).toBe(403);

    // Transaction still posted (0 voided)
    const memberTxStatus = await withScope(
      owner.ctx,
      async (tx) => {
        const r = await tx.client.query<{ status: string }>(
          "SELECT status FROM public.transactions WHERE id = $1::uuid",
          [memberBatch.postedIds[0]!],
        );
        return r.rows[0]!.status;
      },
      { pool: appPool },
    );
    expect(memberTxStatus).toBe("posted");
  });

  // =========================================================================
  // Regression Tests for M3v2-08 Review Findings #1 – #6
  // =========================================================================

  it("[Finding #1] blocks opening balance rollback when a later posted transaction would be orphaned before before_opening_on", async () => {
    const user = await signUpUser("OpeningOrphanGuard");
    const acc = await createAccount(user, {
      name: "Orphan Guard Checking",
      openingBalanceOn: "2026-03-10",
      openingBalanceMinor: "100000",
    });

    // Batch 1 imports txEarly (2026-03-05, -3000), rebasing opening_balance_on -> 2026-03-05 (103000, rev 2)
    const batch1 = await previewAndCommitCsv(
      user,
      acc.id,
      [["2026-03-05", "EarlyMerchant", "Early import", "-30.00", "PLN", "ORPH-1"]],
      { acceptOpeningChange: true },
    );
    const txEarlyId = batch1.postedIds[0]!;

    const accAfterBatch1 = await withScope(
      user.ctx,
      async (tx) => {
        const r = await tx.client.query<{
          opening_balance_on: string;
          opening_balance_minor: string;
          revision: string;
        }>(
          `SELECT opening_balance_on::text AS opening_balance_on,
                  opening_balance_minor::text AS opening_balance_minor,
                  revision::text AS revision
           FROM public.accounts WHERE id = $1::uuid`,
          [acc.id],
        );
        return r.rows[0]!;
      },
      { pool: appPool },
    );
    expect(String(accAfterBatch1.opening_balance_on).slice(0, 10)).toBe(
      "2026-03-05",
    );
    expect(accAfterBatch1.opening_balance_minor).toBe("103000");
    expect(accAfterBatch1.revision).toBe("2");

    // Preview BEFORE posting txOther -> looks clean (safe includes txEarly and acc.id)
    const stalePreviewRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${batch1.batchId}/rollback`,
      headers: readHeaders(user),
    });
    expect(stalePreviewRes.statusCode).toBe(200);
    const stalePreview = stalePreviewRes.json() as RollbackPlanDto;
    expect(stalePreview.canFullRollback).toBe(true);
    expect(stalePreview.blocked).toEqual([]);

    // User manually posts txOther (2026-03-06, -5000): >= 2026-03-05 so accounts.revision stays 2!
    const txOther = await postManualTx(user, {
      accountId: acc.id,
      bookedOn: "2026-03-06",
      amountMinor: "-5000",
      payee: "ManualLater",
      title: "Between 03-05 and 03-10",
    });

    // Publish an active wealth_days run so we verify rollback recalculates wealth_days cleanly
    const sharedScope = await withScope(
      user.ctx,
      async (tx) => {
        const sRes = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility
           FROM public.accounts WHERE id = $1::uuid`,
          [acc.id],
        );
        const r = sRes.rows[0]!;
        return {
          workspace_id: r.workspace_id,
          scope_id: r.scope_id,
          owner_user_id: r.owner_user_id,
          visibility: r.visibility,
        } satisfies Scope;
      },
      { pool: appPool },
    );
    const runId = await backfill(
      user.ctx,
      sharedScope,
      "2026-03-05",
      "2026-03-20",
      { pool: appPool },
    );
    await publish(runId, { ctx: user.ctx, pool: appPool });

    const accRevAfterOther = await withScope(
      user.ctx,
      async (tx) => {
        const r = await tx.client.query<{ revision: string }>(
          "SELECT revision::text AS revision FROM public.accounts WHERE id = $1::uuid",
          [acc.id],
        );
        return r.rows[0]!.revision;
      },
      { pool: appPool },
    );
    expect(accRevAfterOther).toBe("2");

    // Executing with stale digest MUST fail 409 ROLLBACK_DIGEST_MISMATCH (0 voided)
    const staleExecRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${batch1.batchId}/rollback`,
      headers: writeHeaders(user, `orphan-stale-${crypto.randomUUID()}`),
      payload: { digest: stalePreview.digest, mode: "full" },
    });
    expect(staleExecRes.statusCode).toBe(409);
    expect((staleExecRes.json() as { code: string }).code).toBe(
      "ROLLBACK_DIGEST_MISMATCH",
    );

    // Fresh preview MUST block opening with OPENING_DEPENDENT_ON_RETAINED while keeping txEarly safe
    const freshPreviewRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${batch1.batchId}/rollback`,
      headers: readHeaders(user),
    });
    expect(freshPreviewRes.statusCode).toBe(200);
    const freshPreview = freshPreviewRes.json() as RollbackPlanDto;
    expect(freshPreview.canFullRollback).toBe(false);
    expect(freshPreview.canSafeRollback).toBe(true);
    expect(freshPreview.safe).toEqual([txEarlyId]);
    expect(freshPreview.blocked).toEqual([
      expect.objectContaining({
        id: acc.id,
        kind: "opening",
        reason: "OPENING_DEPENDENT_ON_RETAINED",
      }),
    ]);

    // Full mode with fresh digest -> 409 ROLLBACK_BLOCKED (0 changes)
    const fullBlockedRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${batch1.batchId}/rollback`,
      headers: writeHeaders(user, `orphan-full-${crypto.randomUUID()}`),
      payload: { digest: freshPreview.digest, mode: "full" },
    });
    expect(fullBlockedRes.statusCode).toBe(409);
    expect((fullBlockedRes.json() as { code: string }).code).toBe(
      "ROLLBACK_BLOCKED",
    );

    // Safe mode voids txEarly ONLY, keeps opening at 2026-03-05 (103000), and preserves txOther in balance & wealth_days!
    const safeExecRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${batch1.batchId}/rollback`,
      headers: writeHeaders(user, `orphan-safe-${crypto.randomUUID()}`),
      payload: { digest: freshPreview.digest, mode: "safe" },
    });
    expect(safeExecRes.statusCode).toBe(200);
    const safeBody = safeExecRes.json() as RollbackExecuteDto;
    expect(safeBody.batch.status).toBe("partially_reversed");
    expect(safeBody.voidedIds).toEqual([txEarlyId]);
    expect(safeBody.revertedOpening).toBe(false);

    const postCheck = await withScope(
      user.ctx,
      async (tx) => {
        const accRow = await tx.client.query<{
          opening_balance_on: string;
          opening_balance_minor: string;
        }>(
          `SELECT opening_balance_on::text AS opening_balance_on,
                  opening_balance_minor::text AS opening_balance_minor
           FROM public.accounts WHERE id = $1::uuid`,
          [acc.id],
        );
        const txRows = await tx.client.query<{ id: string; status: string }>(
          "SELECT id, status FROM public.transactions WHERE id = ANY($1::uuid[])",
          [[txEarlyId, txOther.id]],
        );
        const bal = await balance(tx, acc.id, "2026-03-20");
        const wealthRes = await tx.client.query<{
          cash_minor: string;
          total_minor: string;
        }>(
          `SELECT wd.cash_minor::text AS cash_minor,
                  wd.total_minor::text AS total_minor
           FROM public.wealth_days AS wd
           JOIN public.valuation_runs AS vr
             ON vr.workspace_id = wd.workspace_id
            AND vr.scope_id = wd.scope_id
            AND vr.id = wd.run_id
           WHERE wd.day = '2026-03-20'::date
             AND vr.is_active = true
           ORDER BY vr.generation DESC
           LIMIT 1`,
        );
        return {
          openingOn: String(accRow.rows[0]!.opening_balance_on).slice(0, 10),
          openingMinor: accRow.rows[0]!.opening_balance_minor,
          txStatus: Object.fromEntries(
            txRows.rows.map((r) => [r.id, r.status]),
          ),
          balanceMinor: bal.minor,
          wealthCashMinor: wealthRes.rows[0]?.cash_minor ?? null,
          wealthTotalMinor: wealthRes.rows[0]?.total_minor ?? null,
        };
      },
      { pool: appPool },
    );
    expect(postCheck.openingOn).toBe("2026-03-05");
    expect(postCheck.openingMinor).toBe("103000");
    expect(postCheck.txStatus[txEarlyId]).toBe("voided");
    expect(postCheck.txStatus[txOther.id]).toBe("posted");
    // 103000 opening - 5000 txOther = 98000 (NOT 100000 with txOther silently excluded!)
    expect(postCheck.balanceMinor).toBe(98000n);
    expect(postCheck.wealthCashMinor).toBe("98000");
    expect(postCheck.wealthTotalMinor).toBe("98000");
  });

  it("[Finding #2] Rollback flow controller unlocks executing/loading after 409 digest mismatch, 409 blocked, and 200 safe rollback without aborting itself", async () => {
    const batchId = crypto.randomUUID();
    const makePlan = (
      digest: string,
      opts: { canFull: boolean; status?: "committed" | "partially_reversed" },
    ): RollbackPlanDto => ({
      batch: {
        id: batchId,
        status: opts.status ?? "committed",
        revision: "2",
      },
      digest,
      safe: ["11111111-1111-4111-8111-111111111111"],
      blocked: opts.canFull
        ? []
        : [
            {
              id: "22222222-2222-4222-8222-222222222222",
              reason: "TRANSACTION_MODIFIED",
              reasons: ["TRANSACTION_MODIFIED"],
              effectId: "33333333-3333-4333-8333-333333333333",
              kind: "created",
            },
          ],
      safeItems: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          effectId: "44444444-4444-4444-8444-444444444444",
          kind: "created",
        },
      ],
      reasonCounts: opts.canFull ? {} : { TRANSACTION_MODIFIED: 1 },
      canFullRollback: opts.canFull,
      canSafeRollback: true,
      alreadyReversed: false,
      legacyWithoutProvenance: false,
      remainingEffectCount: opts.canFull ? 1 : 2,
      reversedEffectCount: 0,
      reversals: [],
    });

    const plan1 = makePlan("a".repeat(64), { canFull: true });
    const plan2 = makePlan("b".repeat(64), { canFull: false });
    const plan3 = makePlan("c".repeat(64), { canFull: false });
    const plan4 = makePlan("d".repeat(64), {
      canFull: false,
      status: "partially_reversed",
    });

    const executeResult: RollbackExecuteDto = {
      batch: { id: batchId, status: "partially_reversed", revision: "3" },
      reversalId: crypto.randomUUID(),
      mode: "safe",
      digest: plan3.digest,
      safe: plan3.safe,
      blocked: plan3.blocked,
      reasonCounts: plan3.reasonCounts,
      voidedIds: ["11111111-1111-4111-8111-111111111111"],
      revertedBackfillIds: [],
      rejectedProposalIds: [],
      revertedOpening: false,
      reversedCount: 1,
      blockedCount: 1,
      alreadyReversed: false,
    };

    const previewQueue: RollbackPlanDto[] = [plan1, plan2, plan3, plan4];
    const postQueue: Array<{ status: number; body: unknown }> = [
      { status: 409, body: { code: "ROLLBACK_DIGEST_MISMATCH" } },
      { status: 409, body: { code: "ROLLBACK_BLOCKED" } },
      { status: 200, body: executeResult },
    ];

    const state = {
      plan: null as RollbackPlanDto | null,
      loading: false,
      executing: false,
      confirmSafe: false,
      errorMessage: null as string | null,
      executed: null as RollbackExecuteDto | null,
      completedCalls: [] as RollbackExecuteDto[],
      executingHistory: [] as boolean[],
    };

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url === "/api/security/csrf") {
        return new Response(JSON.stringify({ csrfToken: "csrf-test-token" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.endsWith("/rollback")) {
        const next = previewQueue.shift()!;
        return new Response(JSON.stringify(next), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.endsWith("/rollback")) {
        const next = postQueue.shift()!;
        return new Response(JSON.stringify(next.body), {
          status: next.status,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };

    const ctrl = createRollbackFlowController({
      batchId,
      t: (key) => key,
      fetchFn: mockFetch,
      sink: {
        setPlan: (p) => {
          state.plan = p;
        },
        setLoading: (l) => {
          state.loading = l;
        },
        setExecuting: (e) => {
          state.executing = e;
          state.executingHistory.push(e);
        },
        setConfirmSafe: (c) => {
          state.confirmSafe = c;
        },
        setErrorMessage: (m) => {
          state.errorMessage = m;
        },
        setExecuted: (r) => {
          state.executed = r;
        },
        onRollbackComplete: (r) => {
          state.completedCalls.push(r);
        },
      },
    });

    // 1. Initial preview
    await ctrl.loadPreview();
    expect(state.loading).toBe(false);
    expect(state.executing).toBe(false);
    expect(state.plan?.digest).toBe(plan1.digest);

    // 2. 409 ROLLBACK_DIGEST_MISMATCH triggers preview refresh AND unlocks executing=false!
    await ctrl.executeRollback("full", state.plan, false);
    expect(state.executing).toBe(false);
    expect(state.loading).toBe(false);
    expect(state.plan?.digest).toBe(plan2.digest);
    expect(state.errorMessage).toBe("day0.rollback.errors.staleDigest");

    // 3. 409 ROLLBACK_BLOCKED triggers preview refresh AND unlocks executing=false!
    await ctrl.executeRollback("full", state.plan, false);
    expect(state.executing).toBe(false);
    expect(state.loading).toBe(false);
    expect(state.plan?.digest).toBe(plan3.digest);
    expect(state.errorMessage).toBe("day0.rollback.errors.blocked");

    // 4. 200 OK safe rollback populates executed + refreshes preview + unlocks executing=false!
    state.confirmSafe = true;
    await ctrl.executeRollback("safe", state.plan, state.confirmSafe);
    expect(state.executing).toBe(false);
    expect(state.loading).toBe(false);
    expect(state.confirmSafe).toBe(false);
    expect(state.executed?.reversalId).toBe(executeResult.reversalId);
    expect(state.completedCalls).toHaveLength(1);
    expect(state.plan?.digest).toBe(plan4.digest);
    expect(state.plan?.batch.status).toBe("partially_reversed");
    expect(state.executingHistory).toEqual([true, false, true, false, true, false]);

    // 5. Unmount/dispose aborts in-flight request without post-unmount state writes
    let abortedSeen = false;
    let postDisposeWrites = 0;
    const hangingFetch: typeof globalThis.fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          abortedSeen = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    const ctrl2 = createRollbackFlowController({
      batchId,
      t: (key) => key,
      fetchFn: hangingFetch,
      sink: {
        setPlan: () => {
          postDisposeWrites += 1;
        },
        setLoading: (v) => {
          if (!v) postDisposeWrites += 1;
        },
        setExecuting: (v) => {
          if (!v) postDisposeWrites += 1;
        },
        setConfirmSafe: () => {},
        setErrorMessage: () => {},
        setExecuted: () => {
          postDisposeWrites += 1;
        },
      },
    });
    const pendingPreview = ctrl2.loadPreview();
    ctrl2.dispose();
    await pendingPreview;
    expect(abortedSeen).toBe(true);
    expect(postDisposeWrites).toBe(0);
  });

  it("[Finding #3] cancels pending job_outbox rows for voided transactions under tresorium_app RLS during HTTP rollback", async () => {
    const user = await signUpUser("JobCancelRls");
    const acc = await createAccount(user, {
      name: "Job Cancel Acc",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "50000",
    });

    const batch = await previewAndCommitCsv(user, acc.id, [
      ["2026-03-10", "JobShop", "Pending job target", "-25.00", "PLN", "JOB-1"],
    ]);
    const txId = batch.postedIds[0]!;

    const unrelatedTx = await postManualTx(user, {
      accountId: acc.id,
      bookedOn: "2026-03-11",
      amountMinor: "-1000",
      payee: "OtherShop",
      title: "Unrelated job target",
    });

    // Seed two pending job_outbox rows under tresorium_app (one for txId, one for unrelatedTx)
    const seededJobs = await withScope(
      user.ctx,
      async (tx) => {
        const metaRes = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: string;
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility
           FROM public.transactions WHERE id = $1::uuid`,
          [txId],
        );
        const s = metaRes.rows[0]!;
        const epochRes = await tx.client.query<{ epoch: string }>(
          `SELECT epoch::text AS epoch FROM public.memberships
           WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
          [user.workspaceId, user.userId],
        );
        const epoch = epochRes.rows[0]!.epoch;

        const j1 = await tx.client.query<{ id: string }>(
          `INSERT INTO public.job_outbox (
             workspace_id, scope_id, owner_user_id, visibility,
             actor_user_id, actor_role, actor_epoch,
             kind, resource_id, effect_window, dedupe_key
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'owner', $6::bigint,
                   'budget.recalc', $7::uuid, '2026-03', $8::text)
           RETURNING id`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            user.userId,
            epoch,
            txId,
            `rollback-job-target-${crypto.randomUUID()}`,
          ],
        );
        const j2 = await tx.client.query<{ id: string }>(
          `INSERT INTO public.job_outbox (
             workspace_id, scope_id, owner_user_id, visibility,
             actor_user_id, actor_role, actor_epoch,
             kind, resource_id, effect_window, dedupe_key
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'owner', $6::bigint,
                   'budget.recalc', $7::uuid, '2026-03', $8::text)
           RETURNING id`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            user.userId,
            epoch,
            unrelatedTx.id,
            `rollback-job-other-${crypto.randomUUID()}`,
          ],
        );
        return { targetJobId: j1.rows[0]!.id, otherJobId: j2.rows[0]!.id };
      },
      { pool: appPool },
    );

    const previewRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${batch.batchId}/rollback`,
      headers: readHeaders(user),
    });
    expect(previewRes.statusCode).toBe(200);
    const plan = previewRes.json() as RollbackPlanDto;

    // Execute rollback via HTTP (runs under tresorium_app!)
    const execRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${batch.batchId}/rollback`,
      headers: writeHeaders(user, `job-cancel-${crypto.randomUUID()}`),
      payload: { digest: plan.digest, mode: "full" },
    });
    expect(execRes.statusCode).toBe(200);

    const jobStates = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          id: string;
          status: string;
          cancelled_at: Date | null;
          cancel_reason: string | null;
          lease_expires_at: Date | null;
        }>(
          `SELECT id, status, cancelled_at, cancel_reason, lease_expires_at
           FROM public.job_outbox
           WHERE id = ANY($1::uuid[])`,
          [[seededJobs.targetJobId, seededJobs.otherJobId]],
        );
        return new Map(res.rows.map((r) => [r.id, r]));
      },
      { pool: appPool },
    );

    const targetJob = jobStates.get(seededJobs.targetJobId)!;
    expect(targetJob.status).toBe("cancelled");
    expect(targetJob.cancelled_at).not.toBeNull();
    expect(targetJob.cancel_reason).toBe("import_rollback");
    expect(targetJob.lease_expires_at).toBeNull();

    const otherJob = jobStates.get(seededJobs.otherJobId)!;
    expect(otherJob.status).toBe("pending");
    expect(otherJob.cancelled_at).toBeNull();
  });

  it("[Finding #4] allows viewer to preview shared batch rollback (GET -> 200) while denying execution (POST -> 403)", async () => {
    const owner = await signUpUser("ViewerPreviewOwner");
    const viewer = await signUpUser("ViewerPreviewReader");

    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
       VALUES ($1::uuid, $2::uuid, 'viewer', 'active', 1)`,
      [owner.workspaceId, viewer.userId],
    );

    const acc = await createAccount(owner, {
      name: "Shared Viewer Acc",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });
    const batch = await previewAndCommitCsv(owner, acc.id, [
      ["2026-03-12", "ViewerShop", "Shared item", "-12.50", "PLN", "VWR-1"],
    ]);

    // Viewer GET preview -> 200 with valid rollback plan (not 404 from FOR UPDATE RLS!)
    const viewerGetRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${batch.batchId}/rollback`,
      headers: readHeaders(viewer, owner.workspaceId),
    });
    expect(viewerGetRes.statusCode).toBe(200);
    const viewerPlan = viewerGetRes.json() as RollbackPlanDto;
    expect(viewerPlan.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(viewerPlan.safe).toEqual([batch.postedIds[0]!]);
    expect(viewerPlan.blocked).toEqual([]);
    expect(viewerPlan.canFullRollback).toBe(true);

    // Viewer POST execution -> 403 Forbidden (0 voided)
    const viewerPostRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${batch.batchId}/rollback`,
      headers: writeHeaders(
        viewer,
        `viewer-exec-${crypto.randomUUID()}`,
        owner.workspaceId,
      ),
      payload: { digest: viewerPlan.digest, mode: "full" },
    });
    expect(viewerPostRes.statusCode).toBe(403);

    const txStatus = await withScope(
      owner.ctx,
      async (tx) => {
        const r = await tx.client.query<{ status: string }>(
          "SELECT status FROM public.transactions WHERE id = $1::uuid",
          [batch.postedIds[0]!],
        );
        return r.rows[0]!.status;
      },
      { pool: appPool },
    );
    expect(txStatus).toBe("posted");
  });

  it("[Finding #5] evaluates booking_confirmations, import_effects, and opening timestamps at full SQL microsecond precision", async () => {
    const user = await signUpUser("MicrosecondPrecision");
    const acc = await createAccount(user, {
      name: "Microsecond Acc",
      openingBalanceOn: "2026-03-10",
      openingBalanceMinor: "100000",
    });

    // Part A: Same-millisecond (+300us) booking_confirmation & later import_effect on source_backfill MUST block
    const txA = await postManualTx(user, {
      accountId: acc.id,
      bookedOn: "2026-03-12",
      amountMinor: "-4000",
      payee: "MicroShopA",
      title: "Same ms confirmation",
    });
    const txB = await postManualTx(user, {
      accountId: acc.id,
      bookedOn: "2026-03-13",
      amountMinor: "-4500",
      payee: "MicroShopB",
      title: "Same ms later effect",
    });

    const microSetup = await withScope(
      user.ctx,
      async (tx) => {
        const scopeRes = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: string;
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility
           FROM public.accounts WHERE id = $1::uuid`,
          [acc.id],
        );
        const s = scopeRes.rows[0]!;
        const scope: Scope = {
          workspace_id: s.workspace_id,
          scope_id: s.scope_id,
          owner_user_id: s.owner_user_id,
          visibility: s.visibility as "private" | "shared",
        };

        // Backfill source_id on txA and txB (rev 2)
        await tx.client.query(
          `UPDATE public.transactions
           SET source_id = 'MICRO-A', revision = revision + 1
           WHERE id = $1::uuid`,
          [txA.id],
        );
        await tx.client.query(
          `UPDATE public.transactions
           SET source_id = 'MICRO-B', revision = revision + 1
           WHERE id = $1::uuid`,
          [txB.id],
        );

        const b1Res = await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, format, input_hash, status, row_count, expires_at, committed_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'csv', $6::text,
                   'committed', 2, now() + interval '1 hour', '2026-03-15 12:00:00.123100+00'::timestamptz)
           RETURNING id`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            acc.id,
            crypto.randomBytes(32).toString("hex"),
          ],
        );
        const batch1Id = b1Res.rows[0]!.id;

        const b2Res = await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, format, input_hash, status, row_count, expires_at, committed_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'csv', $6::text,
                   'committed', 1, now() + interval '1 hour', '2026-03-15 12:00:00.123450+00'::timestamptz)
           RETURNING id`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            acc.id,
            crypto.randomBytes(32).toString("hex"),
          ],
        );
        const batch2Id = b2Res.rows[0]!.id;

        const snaps = await loadTransactionSnapshotsWithDigests(
          tx,
          scope,
          [txA.id, txB.id],
          batch1Id,
        );

        // Batch 1 source_backfill effects at .123100
        await tx.client.query(
          `INSERT INTO public.import_effects (
             workspace_id, scope_id, owner_user_id, visibility,
             batch_id, kind, transaction_id, after_revision, after_digest, created_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'source_backfill',
                   $6::uuid, $7::bigint, $8::text, '2026-03-15 12:00:00.123100+00'::timestamptz),
                  ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'source_backfill',
                   $9::uuid, $10::bigint, $11::text, '2026-03-15 12:00:00.123100+00'::timestamptz)`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            batch1Id,
            txA.id,
            snaps.get(txA.id)!.revision.toString(),
            snaps.get(txA.id)!.digest,
            txB.id,
            snaps.get(txB.id)!.revision.toString(),
            snaps.get(txB.id)!.digest,
          ],
        );

        // External PSD2 booking confirmation on txA ONLY 300us later (.123400, SAME ms .123!)
        await tx.client.query(
          `INSERT INTO public.booking_confirmations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, batch_id, source, source_ref, confirmed_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, NULL,
                   'enable_banking', 'MICRO-PSD2-1', '2026-03-15 12:00:00.123400+00'::timestamptz)`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            txA.id,
          ],
        );

        // Batch 2 import_effects on txB ONLY 350us later (.123450, SAME ms .123!)
        await tx.client.query(
          `INSERT INTO public.import_effects (
             workspace_id, scope_id, owner_user_id, visibility,
             batch_id, kind, transaction_id, after_revision, after_digest, created_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'bank_match',
                   $6::uuid, $7::bigint, $8::text, '2026-03-15 12:00:00.123450+00'::timestamptz)`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            batch2Id,
            txB.id,
            snaps.get(txB.id)!.revision.toString(),
            snaps.get(txB.id)!.digest,
          ],
        );

        // Part B: Two opening effects in the SAME millisecond (.123100 vs .123600)
        // Earlier opening effect (.123100) MUST NOT false-positive OPENING_MODIFIED on the later one (.123600)!
        const acc2Res = await tx.client.query<{ id: string; revision: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text,
                   'Micro Opening Acc', 'checking', 'PLN', 'known', 105000, '2026-03-05')
           RETURNING id, revision::text AS revision`,
          [s.workspace_id, s.scope_id, s.owner_user_id, s.visibility],
        );
        const acc2Id = acc2Res.rows[0]!.id;
        const acc2Rev = BigInt(acc2Res.rows[0]!.revision);
        const openingDigest = await computeOpeningEffectDigest({
          accountId: acc2Id,
          openingState: "known",
          openingMinor: 105000n,
          openingOn: "2026-03-05",
          revision: acc2Rev,
        });

        const openBatchEarlyRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, format, input_hash, status, row_count, expires_at, committed_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'csv', $6::text,
                   'committed', 1, now() + interval '1 hour', '2026-03-15 12:00:00.123100+00'::timestamptz)
           RETURNING id`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            acc2Id,
            crypto.randomBytes(32).toString("hex"),
          ],
        );
        const openBatchLateRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, format, input_hash, status, row_count, expires_at, committed_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'csv', $6::text,
                   'committed', 1, now() + interval '1 hour', '2026-03-15 12:00:00.123600+00'::timestamptz)
           RETURNING id`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            acc2Id,
            crypto.randomBytes(32).toString("hex"),
          ],
        );

        await tx.client.query(
          `INSERT INTO public.import_effects (
             workspace_id, scope_id, owner_user_id, visibility,
             batch_id, kind, account_id,
             before_opening_minor, before_opening_on, before_opening_state,
             after_revision, after_digest, created_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'opening', $6::uuid,
                   100000, '2026-03-10', 'known', $7::bigint, $8::text,
                   '2026-03-15 12:00:00.123100+00'::timestamptz),
                  ($1::uuid, $2::uuid, $3::uuid, $4::text, $9::uuid, 'opening', $6::uuid,
                   102000, '2026-03-08', 'known', $7::bigint, $8::text,
                   '2026-03-15 12:00:00.123600+00'::timestamptz)`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            openBatchEarlyRes.rows[0]!.id,
            acc2Id,
            acc2Rev.toString(),
            openingDigest,
            openBatchLateRes.rows[0]!.id,
          ],
        );

        return {
          batch1Id,
          acc2Id,
          openBatchEarlyId: openBatchEarlyRes.rows[0]!.id,
          openBatchLateId: openBatchLateRes.rows[0]!.id,
        };
      },
      { pool: appPool },
    );

    // Part A assertions: both same-ms later confirmation & later effect MUST block!
    const planA = await withScope(
      user.ctx,
      (tx) => planRollback(tx, microSetup.batch1Id),
      { pool: appPool },
    );
    expect(planA.safe).toEqual([]);
    expect(planA.blocked).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: txA.id,
          reason: "EXTERNAL_BOOKING_CONFIRMATION",
        }),
        expect.objectContaining({
          id: txB.id,
          reason: "LATER_BATCH_EFFECT",
        }),
      ]),
    );

    // Part B assertions: later opening (.123600) is SAFE; earlier opening (.123100) is blocked!
    const planOpenLate = await withScope(
      user.ctx,
      (tx) => planRollback(tx, microSetup.openBatchLateId),
      { pool: appPool },
    );
    expect(planOpenLate.safe).toEqual([microSetup.acc2Id]);
    expect(planOpenLate.blocked).toEqual([]);

    const planOpenEarly = await withScope(
      user.ctx,
      (tx) => planRollback(tx, microSetup.openBatchEarlyId),
      { pool: appPool },
    );
    expect(planOpenEarly.safe).toEqual([]);
    expect(planOpenEarly.blocked).toEqual([
      expect.objectContaining({
        id: microSetup.acc2Id,
        reason: "OPENING_MODIFIED",
      }),
    ]);
  });

  it("[Finding #6] restores rejected commit-time transfer pair digest accurately with multiple prior batch confirmations and a second later rejected pair", async () => {
    const user = await signUpUser("RejectedPairDigestEdge");
    const acc1 = await createAccount(user, {
      name: "PairEdge Acc1",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });
    const acc2 = await createAccount(user, {
      name: "PairEdge Acc2",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });

    // Manual tx1 (-5000, null source_id) on acc1, counter tx2 (+5000) and tx3 (+5000) on acc2
    const tx1 = await postManualTx(user, {
      accountId: acc1.id,
      bookedOn: "2026-03-10",
      amountMinor: "-5000",
      payee: "TransferEdge",
      title: "Multi confirmation & multi rejected pair",
    });
    const tx2 = await postManualTx(user, {
      accountId: acc2.id,
      bookedOn: "2026-03-10",
      amountMinor: "5000",
      payee: "TransferEdge",
      title: "Commit-time pair P1",
    });
    const tx3 = await postManualTx(user, {
      accountId: acc2.id,
      bookedOn: "2026-03-10",
      amountMinor: "5000",
      payee: "TransferEdge",
      title: "Later manual pair P2",
    });

    // Seed TWO prior batches & booking_confirmations on tx1 where batch_id ASC order
    // is strictly OPPOSITE to (source, source_ref) ASC order!
    const pairP1Id = await withScope(
      user.ctx,
      async (tx) => {
        const sRes = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: string;
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility
           FROM public.accounts WHERE id = $1::uuid`,
          [acc1.id],
        );
        const s = sRes.rows[0]!;

        const bARes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, format, input_hash, status, row_count, expires_at, committed_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'csv', $6::text,
                   'committed', 1, now() + interval '1 hour', now() - interval '2 hours')
           RETURNING id`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            acc1.id,
            crypto.randomBytes(32).toString("hex"),
          ],
        );
        const bBRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, format, input_hash, status, row_count, expires_at, committed_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'csv', $6::text,
                   'committed', 1, now() + interval '1 hour', now() - interval '1 hour')
           RETURNING id`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            acc1.id,
            crypto.randomBytes(32).toString("hex"),
          ],
        );
        const [smallerBatchId, largerBatchId] = [
          bARes.rows[0]!.id,
          bBRes.rows[0]!.id,
        ].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())) as [
          string,
          string,
        ];

        // smallerBatchId gets 'ZZZ-ref', largerBatchId gets 'AAA-ref' -> opposite ordering!
        await tx.client.query(
          `INSERT INTO public.booking_confirmations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, batch_id, source, source_ref, confirmed_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid,
                   'csv', 'ZZZ-ref', now() - interval '2 hours'),
                  ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $7::uuid,
                   'csv', 'AAA-ref', now() - interval '1 hour')`,
          [
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            tx1.id,
            smallerBatchId,
            largerBatchId,
          ],
        );

        // Pair tx1 <-> tx2 (P1) BEFORE committing the source_backfill batch
        const paired = await pairDetailed(tx, tx1.id, tx2.id);
        return paired.id;
      },
      { pool: appPool },
    );

    // Commit source_backfill batch on tx1 (matches tx1 by date/amount/payee and backfills source_id)
    const bfBatch = await previewAndCommitCsv(user, acc1.id, [
      [
        "2026-03-10",
        "TransferEdge",
        "Multi confirmation & multi rejected pair",
        "-50.00",
        "PLN",
        "EDGE-BF-1",
      ],
    ]);
    expect(bfBatch.postedIds).toEqual([]);

    // Sanity check: while P1 is still confirmed, tx1 is blocked with CONFIRMED_TRANSFER_PAIR
    const blockedPlan = await withScope(
      user.ctx,
      (tx) => planRollback(tx, bfBatch.batchId),
      { pool: appPool },
    );
    expect(blockedPlan.blocked).toEqual([
      expect.objectContaining({
        id: tx1.id,
        reason: "CONFIRMED_TRANSFER_PAIR",
      }),
    ]);

    // Explicitly unpair commit-time pair P1 -> status = 'rejected'
    await withScope(
      user.ctx,
      (tx) => unpairTransfer(tx, pairP1Id),
      { pool: appPool },
    );

    // Preview MUST recognize tx1 as SAFE (booking_confirmations ORDER BY matches importEffects.ts!)
    const afterP1Plan = await withScope(
      user.ctx,
      (tx) => planRollback(tx, bfBatch.batchId),
      { pool: appPool },
    );
    expect(afterP1Plan.safe).toEqual([tx1.id]);
    expect(afterP1Plan.blocked).toEqual([]);

    // Now create a SECOND manual pair P2 (tx1 <-> tx3) AFTER commit and immediately unpair it!
    await withScope(
      user.ctx,
      async (tx) => {
        const p2 = await pairDetailed(tx, tx1.id, tx3.id);
        await unpairTransfer(tx, p2.id);
      },
      { pool: appPool },
    );

    // Preview with BOTH rejected pairs [P1, P2] MUST STILL recognize tx1 as SAFE (subset [P1] matches!)
    const afterP2Plan = await withScope(
      user.ctx,
      (tx) => planRollback(tx, bfBatch.batchId),
      { pool: appPool },
    );
    expect(afterP2Plan.safe).toEqual([tx1.id]);
    expect(afterP2Plan.blocked).toEqual([]);

    // Real edit on tx1 STILL blocks with TRANSACTION_MODIFIED
    const tx1Rev = await withScope(
      user.ctx,
      async (tx) => {
        const r = await tx.client.query<{ revision: string }>(
          "SELECT revision::text AS revision FROM public.transactions WHERE id = $1::uuid",
          [tx1.id],
        );
        return r.rows[0]!.revision;
      },
      { pool: appPool },
    );
    const editTx1Res = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${tx1.id}`,
      headers: writeHeaders(user, `edit-p2-${crypto.randomUUID()}`),
      payload: { revision: tx1Rev, title: "Edited after unpairing" },
    });
    expect(editTx1Res.statusCode).toBe(200);

    const editedPlan = await withScope(
      user.ctx,
      (tx) => planRollback(tx, bfBatch.batchId),
      { pool: appPool },
    );
    expect(editedPlan.safe).toEqual([]);
    expect(editedPlan.blocked).toEqual([
      expect.objectContaining({
        id: tx1.id,
        reason: "TRANSACTION_MODIFIED",
      }),
    ]);
  });

  it("[Block A2 C1] translates import_effects.after_digest on archive restore ONLY for untouched batches while preserving TRANSACTION_MODIFIED for pre-export edits", async () => {
    const srcUser = await signUpUser("C1SourceUser");
    const acc = await createAccount(srcUser, {
      name: "C1 Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "500000",
    });

    // Batch A: completely untouched committed batch (with opening rebase + 2 created rows!)
    const untouchedBatch = await previewAndCommitCsv(
      srcUser,
      acc.id,
      [
        ["2026-02-20", "PreOpenShop", "Triggers opening rebase", "-25.00", "PLN", "C1-U1"],
        ["2026-03-05", "CleanShop", "Untouched entry", "-40.00", "PLN", "C1-U2"],
      ],
      { acceptOpeningChange: true },
    );
    expect(untouchedBatch.postedIds).toHaveLength(2);

    // Batch B: 1 untouched row + 1 row edited BEFORE export!
    const editedBatch = await previewAndCommitCsv(srcUser, acc.id, [
      ["2026-03-08", "KeepClean", "Stays clean", "-10.00", "PLN", "C1-E1"],
      ["2026-03-09", "EditedPreExport", "Will be edited before export", "-30.00", "PLN", "C1-E2"],
    ]);
    const cleanTxIdB = editedBatch.postedIds[0]!;
    const editedTxIdB = editedBatch.postedIds[1]!;

    const editRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${editedTxIdB}`,
      headers: writeHeaders(srcUser, `c1-edit-${crypto.randomUUID()}`),
      payload: { revision: "1", title: "Modified BEFORE archive export" },
    });
    expect(editRes.statusCode).toBe(200);

    // Export full archive from srcUser
    const archiveBytes = await collectAsyncIterable(
      exportAll(srcUser.ctx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        keyring,
        view: "all",
      }),
    );

    // Restore into a fresh workspace (remapping EVERY UUID across all tables!)
    const dstUser = await signUpUser("C1TargetUser");
    const restorePlan = await planRestore(dstUser.ctx, archiveBytes, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: true,
    });
    const idMap = new Map<string, string>();
    await withScope(
      dstUser.ctx,
      (tx) =>
        restoreArchive(tx, dstUser.ctx, archiveBytes, restorePlan.digest, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          includePrivate: true,
          includeShared: true,
          keyring,
          onIdMap: (m) => {
            for (const [k, v] of m.entries()) idMap.set(k.toLowerCase(), v);
          },
        }),
      { pool: appPool },
    );

    const restoredBatchAId = idMap.get(untouchedBatch.batchId.toLowerCase())!;
    const restoredBatchBId = idMap.get(editedBatch.batchId.toLowerCase())!;
    const restoredCleanTxBId = idMap.get(cleanTxIdB.toLowerCase())!;
    const restoredEditedTxBId = idMap.get(editedTxIdB.toLowerCase())!;
    expect(restoredBatchAId).not.toBe(untouchedBatch.batchId);
    expect(restoredBatchBId).not.toBe(editedBatch.batchId);

    // 1. Batch B (edited BEFORE export): MUST STILL block editedTxB with TRANSACTION_MODIFIED!
    //    (NEVER legitimizes pre-export edits, while cleanTxB remains safe!)
    const planBRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${restoredBatchBId}/rollback`,
      headers: readHeaders(dstUser),
    });
    expect(planBRes.statusCode).toBe(200);
    const planB = planBRes.json() as {
      digest: string;
      safe: string[];
      blocked: Array<{ id: string; reason: string }>;
      canFullRollback: boolean;
    };
    expect(planB.canFullRollback).toBe(false);
    expect(planB.safe).toEqual([restoredCleanTxBId]);
    expect(planB.blocked).toEqual([
      expect.objectContaining({
        id: restoredEditedTxBId,
        reason: "TRANSACTION_MODIFIED",
      }),
    ]);

    const fullBRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${restoredBatchBId}/rollback`,
      headers: writeHeaders(dstUser, `c1-full-b-${crypto.randomUUID()}`),
      payload: { digest: planB.digest, mode: "full" },
    });
    expect(fullBRes.statusCode).toBe(409);
    expect(fullBRes.json()).toMatchObject({ code: "ROLLBACK_BLOCKED" });

    // 2. Batch A (untouched BEFORE export, including created rows + opening effect):
    //    GET /imports/:id/rollback reports ALL effects safe, and full rollback succeeds cleanly!
    const planARes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${restoredBatchAId}/rollback`,
      headers: readHeaders(dstUser),
    });
    expect(planARes.statusCode).toBe(200);
    const planA = planARes.json() as {
      digest: string;
      safe: string[];
      blocked: Array<{ id: string; reason: string }>;
      canFullRollback: boolean;
    };
    expect(planA.blocked).toEqual([]);
    expect(planA.canFullRollback).toBe(true);
    expect(planA.safe).toHaveLength(3); // 2 created txs + 1 opening effect!

    const fullARes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${restoredBatchAId}/rollback`,
      headers: writeHeaders(dstUser, `c1-full-a-${crypto.randomUUID()}`),
      payload: { digest: planA.digest, mode: "full" },
    });
    expect(fullARes.statusCode).toBe(200);
    expect(fullARes.json()).toMatchObject({
      batch: { id: restoredBatchAId, status: "reversed" },
      revertedOpening: true,
      reversedCount: 3,
      blockedCount: 0,
    });
  }, 60_000);

  it("[Block A2 I1] rediscovers rollback-rejected transfer proposals on re-import while keeping explicitly user-rejected pairs permanently suppressed", async () => {
    const user = await signUpUser("I1TransferProposalRediscover");
    const accA = await createAccount(user, {
      name: "I1 Account A",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "500000",
    });
    const accB = await createAccount(user, {
      name: "I1 Account B",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "500000",
    });

    // Seed two inflows on Account B that will match fee-bearing outflows on Account A as 'proposed' pairs
    const inflow1 = await postManualTx(user, {
      accountId: accB.id,
      bookedOn: "2026-03-10",
      amountMinor: "9500",
      payee: "Own Transfer In 1",
      title: "Fee transfer 1 (100 - 5 fee)",
    });
    const inflow2 = await postManualTx(user, {
      accountId: accB.id,
      bookedOn: "2026-03-18",
      amountMinor: "19000",
      payee: "Own Transfer In 2",
      title: "Fee transfer 2 (200 - 10 fee)",
    });

    // 1. Batch 1 creates outflow1 (-100 PLN) on Account A -> auto-proposes fee pair P1 (outflow1 <-> inflow1)
    const b1 = await previewAndCommitCsv(user, accA.id, [
      ["2026-03-10", "Own Transfer Out 1", "Fee transfer 1", "-100.00", "PLN", "I1-T1"],
    ]);
    expect(b1.transferPairs).toHaveLength(1);
    expect(b1.transferPairs[0]!.status).toBe("proposed");
    const tx1Id = b1.postedIds[0]!;
    const p1Id = b1.transferPairs[0]!.id;

    // Full rollback Batch 1 -> voids tx1 AND rollback-rejects P1 with explicit provenance (revision = 2)!
    const rb1Plan = await withScope(
      user.ctx,
      (tx) => planRollback(tx, b1.batchId),
      { pool: appPool },
    );
    expect(rb1Plan.blocked).toEqual([]);
    await withScope(
      user.ctx,
      (tx) => reverseBatch(tx, user.ctx, b1.batchId, rb1Plan.digest, "full"),
      { pool: appPool },
    );

    const p1ReversalMeta = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          revision: string;
          void_revision: string;
          after_revision: string;
        }>(
          `SELECT
             re.revision::text AS revision,
             re.void_revision::text AS void_revision,
             ie.after_revision::text AS after_revision
           FROM public.import_effects AS ie
           JOIN public.reversal_effects AS re
             ON re.workspace_id = ie.workspace_id
            AND re.scope_id = ie.scope_id
            AND re.effect_id = ie.id
           WHERE ie.batch_id = $1::uuid
             AND ie.kind = 'proposal'
             AND ie.pair_id = $2::uuid`,
          [b1.batchId, p1Id],
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
    expect(p1ReversalMeta).toEqual({
      revision: "2",
      void_revision: "2",
      after_revision: "1",
    });

    // Verify archive export -> restore round-trip preserves reversal_effects.revision = 2 verbatim
    // so rollback-rejected proposals are STILL rediscovered after restore into a new workspace!
    const archiveChunks: Buffer[] = [];
    for await (const chunk of exportAll(user.ctx, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      view: "all",
      keyring,
    })) {
      archiveChunks.push(Buffer.from(chunk));
    }
    const i1ArchiveBytes = new Uint8Array(Buffer.concat(archiveChunks));
    const restoreTargetUser = await signUpUser("I1RestoreTarget");
    const i1RestorePlan = await planRestore(restoreTargetUser.ctx, i1ArchiveBytes, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: true,
      keyring,
    });
    await withScope(
      restoreTargetUser.ctx,
      (tx) =>
        restoreArchive(
          tx,
          restoreTargetUser.ctx,
          i1ArchiveBytes,
          i1RestorePlan.digest,
          {
            pool: appPool,
            bootstrapDb: bootstrapPool,
            includePrivate: true,
            includeShared: true,
            keyring,
          },
        ),
      { pool: appPool },
    );

    const restoredRevCheck = await withScope(
      restoreTargetUser.ctx,
      async (tx) => {
        const reRes = await tx.client.query<{
          revision: string;
          void_revision: string;
          after_revision: string;
          pair_id: string;
        }>(
          `SELECT
             re.revision::text AS revision,
             re.void_revision::text AS void_revision,
             ie.after_revision::text AS after_revision,
             ie.pair_id
           FROM public.reversal_effects AS re
           JOIN public.import_effects AS ie
             ON ie.workspace_id = re.workspace_id
            AND ie.scope_id = re.scope_id
            AND ie.id = re.effect_id
           WHERE ie.kind = 'proposal'`,
        );
        const restoredPairRow = await tx.client.query<{
          id: string;
          workspace_id: string;
          scope_id: string;
          left_transaction_id: string;
          right_transaction_id: string;
          status: string;
          revision: string;
        }>(
          `SELECT
             id,
             workspace_id,
             scope_id,
             left_transaction_id,
             right_transaction_id,
             status,
             revision::text AS revision
           FROM public.transfer_pairs
           WHERE id = $1::uuid`,
          [reRes.rows[0]!.pair_id],
        );
        const restoredPair = restoredPairRow.rows[0]!;
        // Reactivate the restored voided outflow leg and run detectTransfers to prove
        // the preserved reversal_effects.revision = 2 marker STILL allows rediscovery!
        await tx.client.query(
          `UPDATE public.transactions
           SET status = 'posted', voided_at = NULL, revision = revision + 1
           WHERE id = $1::uuid`,
          [restoredPair.left_transaction_id],
        );
        const rediscoveredAfterRestore = await detectTransfers(
          tx,
          {
            workspaceId: restoredPair.workspace_id,
            scopeId: restoredPair.scope_id,
          },
          { seedTransactionIds: [restoredPair.left_transaction_id] },
        );
        return {
          proposalRev: {
            revision: reRes.rows[0]!.revision,
            void_revision: reRes.rows[0]!.void_revision,
            after_revision: reRes.rows[0]!.after_revision,
          },
          restoredPair,
          rediscoveredAfterRestore,
        };
      },
      { pool: appPool },
    );
    expect(restoredRevCheck.proposalRev).toEqual({
      revision: "2",
      void_revision: "2",
      after_revision: "1",
    });
    expect(restoredRevCheck.rediscoveredAfterRestore).toHaveLength(1);
    expect(restoredRevCheck.rediscoveredAfterRestore[0]!.id).not.toBe(
      restoredRevCheck.restoredPair.id,
    );
    expect(restoredRevCheck.rediscoveredAfterRestore[0]!.status).toBe("proposed");
    expect(restoredRevCheck.rediscoveredAfterRestore[0]!.leftTransactionId).toBe(
      restoredRevCheck.restoredPair.left_transaction_id,
    );
    expect(restoredRevCheck.rediscoveredAfterRestore[0]!.rightTransactionId).toBe(
      restoredRevCheck.restoredPair.right_transaction_id,
    );

    // Re-import (restore) outflow1 via preview + commit with restore confirmation ->
    // detectTransfers MUST rediscover a fresh 'proposed' transfer pair (tx1 <-> inflow1)!
    const prevRestore1 = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user),
      payload: {
        accountId: accA.id,
        format: "csv",
        fileBase64: toBase64(
          makeCustomCsv([
            ["2026-03-10", "Own Transfer Out 1", "Fee transfer 1", "-100.00", "PLN", "I1-T1"],
          ]),
        ),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(prevRestore1.statusCode).toBe(200);
    const pr1 = prevRestore1.json() as {
      batch: { id: string; revision: string; inputHash: string };
      rows: Array<{
        rowIndex: number;
        voidedSource: { eligible: boolean; effectId: string; expectedRevision: string } | null;
      }>;
    };
    expect(pr1.rows[0]!.voidedSource?.eligible).toBe(true);

    const commitRestore1 = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pr1.batch.id}/commit`,
      headers: writeHeaders(user, `i1-r1-${crypto.randomUUID()}`),
      payload: {
        revision: pr1.batch.revision,
        inputHash: pr1.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: pr1.rows[0]!.voidedSource!.effectId,
            expectedRevision: pr1.rows[0]!.voidedSource!.expectedRevision,
          },
        ],
      },
    });
    expect(commitRestore1.statusCode).toBe(200);
    const cr1 = commitRestore1.json() as {
      restoredIds: string[];
      transferPairs: Array<{ id: string; status: string; leftTransactionId: string; rightTransactionId: string }>;
    };
    expect(cr1.restoredIds).toEqual([tx1Id]);
    expect(cr1.transferPairs).toHaveLength(1);
    expect(cr1.transferPairs[0]!.id).not.toBe(p1Id);
    expect(cr1.transferPairs[0]!.status).toBe("proposed");
    expect(cr1.transferPairs[0]!.leftTransactionId).toBe(tx1Id);
    expect(cr1.transferPairs[0]!.rightTransactionId).toBe(inflow1.id);

    // 2. Contrast: Batch 2 creates outflow2 (-200 PLN) -> proposes P2 (outflow2 <-> inflow2).
    //    User EXPLICITLY rejects P2 BEFORE rolling back Batch 2!
    const b2 = await previewAndCommitCsv(user, accA.id, [
      ["2026-03-18", "Own Transfer Out 2", "Fee transfer 2", "-200.00", "PLN", "I1-T2"],
    ]);
    expect(b2.transferPairs).toHaveLength(1);
    const p2Id = b2.transferPairs[0]!.id;
    const tx2Id = b2.postedIds[0]!;

    await withScope(
      user.ctx,
      (tx) => unpairTransfer(tx, p2Id),
      { pool: appPool },
    );

    const rb2Plan = await withScope(
      user.ctx,
      (tx) => planRollback(tx, b2.batchId),
      { pool: appPool },
    );
    expect(rb2Plan.blocked).toEqual([]);
    await withScope(
      user.ctx,
      (tx) => reverseBatch(tx, user.ctx, b2.batchId, rb2Plan.digest, "full"),
      { pool: appPool },
    );

    const p2ReversalMeta = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          revision: string;
          void_revision: string;
          after_revision: string;
        }>(
          `SELECT
             re.revision::text AS revision,
             re.void_revision::text AS void_revision,
             ie.after_revision::text AS after_revision
           FROM public.import_effects AS ie
           JOIN public.reversal_effects AS re
             ON re.workspace_id = ie.workspace_id
            AND re.scope_id = ie.scope_id
            AND re.effect_id = ie.id
           WHERE ie.batch_id = $1::uuid
             AND ie.kind = 'proposal'
             AND ie.pair_id = $2::uuid`,
          [b2.batchId, p2Id],
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
    expect(p2ReversalMeta).toEqual({
      revision: "1",
      void_revision: "1",
      after_revision: "1",
    });

    // Restore outflow2 -> explicitly user-rejected pair (tx2 <-> inflow2) MUST stay suppressed!
    const prevRestore2 = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user),
      payload: {
        accountId: accA.id,
        format: "csv",
        fileBase64: toBase64(
          makeCustomCsv([
            ["2026-03-18", "Own Transfer Out 2", "Fee transfer 2", "-200.00", "PLN", "I1-T2"],
          ]),
        ),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(prevRestore2.statusCode).toBe(200);
    const pr2 = prevRestore2.json() as {
      batch: { id: string; revision: string; inputHash: string };
      rows: Array<{
        voidedSource: { eligible: boolean; effectId: string; expectedRevision: string } | null;
      }>;
    };
    const commitRestore2 = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pr2.batch.id}/commit`,
      headers: writeHeaders(user, `i1-r2-${crypto.randomUUID()}`),
      payload: {
        revision: pr2.batch.revision,
        inputHash: pr2.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: pr2.rows[0]!.voidedSource!.effectId,
            expectedRevision: pr2.rows[0]!.voidedSource!.expectedRevision,
          },
        ],
      },
    });
    expect(commitRestore2.statusCode).toBe(200);
    const cr2 = commitRestore2.json() as {
      restoredIds: string[];
      transferPairs: Array<{ id: string }>;
    };
    expect(cr2.restoredIds).toEqual([tx2Id]);
    expect(cr2.transferPairs).toEqual([]);
    void inflow2;

    // 3. Simulated pre-1806a80 ambiguous historical rejection row:
    //    User explicitly rejects P3 (tp.revision = 2 > after_revision = 1), AND the
    //    historical rollback recorded void_revision = 2 (= tp.revision) with revision = 1.
    //    detectTransfers MUST fail closed and keep (tx3 <-> inflow3) permanently suppressed!
    const inflow3 = await postManualTx(user, {
      accountId: accB.id,
      bookedOn: "2026-03-25",
      amountMinor: "28500",
      payee: "Own Transfer In 3",
      title: "Fee transfer 3 (300 - 15 fee)",
    });
    const b3 = await previewAndCommitCsv(user, accA.id, [
      ["2026-03-25", "Own Transfer Out 3", "Fee transfer 3", "-300.00", "PLN", "I1-T3"],
    ]);
    expect(b3.transferPairs).toHaveLength(1);
    const p3Id = b3.transferPairs[0]!.id;
    const tx3Id = b3.postedIds[0]!;

    // User explicitly rejects P3 (tp.revision becomes 2)
    await withScope(
      user.ctx,
      (tx) => unpairTransfer(tx, p3Id),
      { pool: appPool },
    );

    // Simulate the historical pre-1806a80 rollback rows directly (void_revision = 2 = tp.revision,
    // revision = 1 on reversal_effects for the user-rejected proposal effect + voided tx3).
    await withScope(
      user.ctx,
      async (tx) => {
        const effsRes = await tx.client.query<{
          id: string;
          kind: string;
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: string;
        }>(
          `SELECT id, kind, workspace_id, scope_id, owner_user_id, visibility
           FROM public.import_effects
           WHERE batch_id = $1::uuid`,
          [b3.batchId],
        );
        const createdEff = effsRes.rows.find((e) => e.kind === "created")!;
        const proposalEff = effsRes.rows.find((e) => e.kind === "proposal")!;

        await tx.client.query(
          `UPDATE public.transactions
           SET status = 'voided', voided_at = now(), revision = revision + 1
           WHERE id = $1::uuid`,
          [tx3Id],
        );
        await tx.client.query(
          `UPDATE public.import_batches
           SET status = 'reversed', revision = revision + 1
           WHERE id = $1::uuid`,
          [b3.batchId],
        );
        const revIns = await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_reversals (
             workspace_id, scope_id, owner_user_id, visibility,
             batch_id, actor_id, mode, digest, reversed_count, blocked_count, reason_counts
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid, 'full', $7::text, 2, 0, '{}'::jsonb)
           RETURNING id`,
          [
            createdEff.workspace_id,
            createdEff.scope_id,
            createdEff.owner_user_id,
            createdEff.visibility,
            b3.batchId,
            user.userId,
            "b".repeat(64),
          ],
        );
        const revId = revIns.rows[0]!.id;
        await tx.client.query(
          `INSERT INTO public.reversal_effects (
             workspace_id, scope_id, owner_user_id, visibility,
             reversal_id, effect_id, void_revision, revision
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid, 2, 1),
             ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $7::uuid, 2, 1)`,
          [
            createdEff.workspace_id,
            createdEff.scope_id,
            createdEff.owner_user_id,
            createdEff.visibility,
            revId,
            createdEff.id,
            proposalEff.id,
          ],
        );
      },
      { pool: appPool },
    );

    const prevRestore3 = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user),
      payload: {
        accountId: accA.id,
        format: "csv",
        fileBase64: toBase64(
          makeCustomCsv([
            ["2026-03-25", "Own Transfer Out 3", "Fee transfer 3", "-300.00", "PLN", "I1-T3"],
          ]),
        ),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(prevRestore3.statusCode).toBe(200);
    const pr3 = prevRestore3.json() as {
      batch: { id: string; revision: string; inputHash: string };
      rows: Array<{
        voidedSource: { eligible: boolean; effectId: string; expectedRevision: string } | null;
      }>;
    };
    expect(pr3.rows[0]!.voidedSource?.eligible).toBe(true);
    const commitRestore3 = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pr3.batch.id}/commit`,
      headers: writeHeaders(user, `i1-r3-${crypto.randomUUID()}`),
      payload: {
        revision: pr3.batch.revision,
        inputHash: pr3.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: pr3.rows[0]!.voidedSource!.effectId,
            expectedRevision: pr3.rows[0]!.voidedSource!.expectedRevision,
          },
        ],
      },
    });
    expect(commitRestore3.statusCode).toBe(200);
    const cr3 = commitRestore3.json() as {
      restoredIds: string[];
      transferPairs: Array<{ id: string }>;
    };
    expect(cr3.restoredIds).toEqual([tx3Id]);
    // Ambiguous historical revision = 1 row MUST stay suppressed fail-closed!
    expect(cr3.transferPairs).toEqual([]);
    void inflow3;
  }, 90_000);

  it("[Block A2 I3 & Minors #12, #14, #15] rolls back duplicate-only batches holding confirmed statement_coverage, enforces latest reversal digest+mode matching, documents GET 409, and translates LINKED_FLOW_OCCURRENCE in EN/PL", async () => {
    const user = await signUpUser("I3CoverageOnlyAndMinors");
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: writeHeaders(user, `i3-mod-${crypto.randomUUID()}`),
          payload: { enabledModules: ["data_health"] },
        })
      ).statusCode,
    ).toBe(200);
    const acc = await createAccount(user, {
      name: "I3 Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });

    // 1. Seed Batch 1 with one real row
    const rows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = [["2026-03-05", "Shop", "Entry 1", "-20.00", "PLN", "I3-DUP-1"]];
    const b1 = await previewAndCommitCsv(user, acc.id, rows);
    const origTxId = b1.postedIds[0]!;

    // 2. Preview Batch 2 (duplicate-only) -> verify GET /imports/:id/rollback returns 409 while still in preview (Minor #15)
    const prev2Res = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user),
      payload: {
        accountId: acc.id,
        format: "csv",
        fileBase64: toBase64(makeCustomCsv(rows)),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(prev2Res.statusCode).toBe(200);
    const prev2 = prev2Res.json() as {
      batch: { id: string; revision: string; inputHash: string };
    };

    const previewRollback409 = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${prev2.batch.id}/rollback`,
      headers: readHeaders(user),
    });
    expect(previewRollback409.statusCode).toBe(409);

    // Commit Batch 2 with confirmed statementPeriod (0 import_effects rows, 1 statement_coverage row!)
    const commit2Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${prev2.batch.id}/commit`,
      headers: writeHeaders(user, `i3-c2-${crypto.randomUUID()}`),
      payload: {
        revision: prev2.batch.revision,
        inputHash: prev2.batch.inputHash,
        statementPeriod: {
          fromDay: "2026-03-01",
          toDay: "2026-03-31",
          confirmed: true,
        },
      },
    });
    expect(commit2Res.statusCode).toBe(200);
    const commit2 = commit2Res.json() as {
      postedIds: string[];
      duplicateIds: string[];
      statementCoverage: { id: string } | null;
    };
    expect(commit2.postedIds).toEqual([]);
    expect(commit2.duplicateIds).toEqual([origTxId]);
    expect(commit2.statementCoverage).not.toBeNull();
    const coverageId = commit2.statementCoverage!.id;

    // DataHealth sees full coverage for 2026-03 before rollback
    const healthBefore = await withScope(
      user.ctx,
      (tx) => getDataHealth(tx, "all", { from: "2026-03-01", to: "2026-04-01" }),
      { pool: appPool },
    );
    expect(
      healthBefore.accountCoverage.find((a) => a.accountId === acc.id)?.status,
    ).toBe("complete");

    // GET /imports/:batch2Id/rollback MUST classify Batch 2 as modern coverage-only (NOT legacy!)
    const plan2Res = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${prev2.batch.id}/rollback`,
      headers: readHeaders(user),
    });
    expect(plan2Res.statusCode).toBe(200);
    const plan2 = plan2Res.json() as {
      digest: string;
      safe: string[];
      blocked: Array<{ id: string; reason: string }>;
      canFullRollback: boolean;
      canSafeRollback: boolean;
      legacyWithoutProvenance: boolean;
    };
    expect(plan2.legacyWithoutProvenance).toBe(false);
    expect(plan2.blocked).toEqual([]);
    expect(plan2.safe).toEqual([coverageId]);
    expect(plan2.canFullRollback).toBe(true);
    expect(plan2.canSafeRollback).toBe(true);

    // Execute full rollback on Batch 2 -> transitions to 'reversed', touches 0 transactions,
    // and retracts statement_coverage from data_health!
    const exec2Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${prev2.batch.id}/rollback`,
      headers: writeHeaders(user, `i3-rb2-${crypto.randomUUID()}`),
      payload: { digest: plan2.digest, mode: "full" },
    });
    expect(exec2Res.statusCode).toBe(200);
    expect(exec2Res.json()).toMatchObject({
      batch: { id: prev2.batch.id, status: "reversed" },
      voidedIds: [],
      reversedCount: 0,
      blockedCount: 0,
      alreadyReversed: false,
    });

    // Original transaction stays posted and data_health retracts coverage back to 'unknown'!
    const healthAfter = await withScope(
      user.ctx,
      (tx) => getDataHealth(tx, "all", { from: "2026-03-01", to: "2026-04-01" }),
      { pool: appPool },
    );
    expect(
      healthAfter.accountCoverage.find((a) => a.accountId === acc.id)?.status,
    ).toBe("unknown");

    // Duplicate-only batch with booking_confirmations and NO statement_coverage -> NOT legacy!
    const b3 = await previewAndCommitCsv(user, acc.id, rows);
    expect(b3.postedIds).toEqual([]);
    const plan3Res = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${b3.batchId}/rollback`,
      headers: readHeaders(user),
    });
    expect(plan3Res.statusCode).toBe(200);
    expect(plan3Res.json()).toMatchObject({
      legacyWithoutProvenance: false,
      blocked: [],
      safe: [],
      canFullRollback: false,
      canSafeRollback: false,
    });

    // 3. [Minor #14] Multi-step rollback (safe #1 -> full #2): retry ONLY matches latest reversal + matching mode!
    const b4 = await previewAndCommitCsv(user, acc.id, [
      ["2026-03-11", "RetryA", "Row A", "-10.00", "PLN", "M14-A"],
      ["2026-03-12", "RetryB", "Row B", "-12.00", "PLN", "M14-B"],
    ]);
    const tx4B = b4.postedIds[1]!;

    // Temporarily tag tx4B so safe rollback #1 voids only tx4A
    const tagRes = await app.inject({
      method: "POST",
      url: "/api/v1/tags",
      headers: writeHeaders(user, `m14-tag-${crypto.randomUUID()}`),
      payload: { name: "TempBlockTag" },
    });
    expect(tagRes.statusCode).toBe(201);
    const tagId = (tagRes.json() as { tag: { id: string } }).tag.id;
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/v1/transactions/${tx4B}/tags`,
          headers: writeHeaders(user, `m14-put1-${crypto.randomUUID()}`),
          payload: { tagIds: [tagId] },
        })
      ).statusCode,
    ).toBe(200);

    const p4Step1 = (
      await app.inject({
        method: "GET",
        url: `/api/v1/imports/${b4.batchId}/rollback`,
        headers: readHeaders(user),
      })
    ).json() as { digest: string };

    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/imports/${b4.batchId}/rollback`,
          headers: writeHeaders(user, `m14-s1-${crypto.randomUUID()}`),
          payload: { digest: p4Step1.digest, mode: "safe" },
        })
      ).statusCode,
    ).toBe(200);

    // Untag tx4B -> now remaining tx4B is safe -> execute final 'full' rollback with digest D2!
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/v1/transactions/${tx4B}/tags`,
          headers: writeHeaders(user, `m14-put2-${crypto.randomUUID()}`),
          payload: { tagIds: [] },
        })
      ).statusCode,
    ).toBe(200);

    const p4Step2 = (
      await app.inject({
        method: "GET",
        url: `/api/v1/imports/${b4.batchId}/rollback`,
        headers: readHeaders(user),
      })
    ).json() as { digest: string };
    expect(p4Step2.digest).not.toBe(p4Step1.digest);

    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/imports/${b4.batchId}/rollback`,
          headers: writeHeaders(user, `m14-s2-${crypto.randomUUID()}`),
          payload: { digest: p4Step2.digest, mode: "full" },
        })
      ).statusCode,
    ).toBe(200);

    // Retry with OLD digest (step 1) -> MUST fail 409 ROLLBACK_DIGEST_MISMATCH!
    const retryOldDigest = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${b4.batchId}/rollback`,
      headers: writeHeaders(user, `m14-old-${crypto.randomUUID()}`),
      payload: { digest: p4Step1.digest, mode: "safe" },
    });
    expect(retryOldDigest.statusCode).toBe(409);
    expect(retryOldDigest.json()).toMatchObject({ code: "ROLLBACK_DIGEST_MISMATCH" });

    // Retry with latest digest (step 2) but WRONG mode ('safe' instead of 'full') -> MUST fail 409!
    const retryWrongMode = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${b4.batchId}/rollback`,
      headers: writeHeaders(user, `m14-wmode-${crypto.randomUUID()}`),
      payload: { digest: p4Step2.digest, mode: "safe" },
    });
    expect(retryWrongMode.statusCode).toBe(409);
    expect(retryWrongMode.json()).toMatchObject({ code: "ROLLBACK_DIGEST_MISMATCH" });

    // Retry with latest digest (step 2) AND matching mode ('full') -> idempotent 200 alreadyReversed: true!
    const retryExact = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${b4.batchId}/rollback`,
      headers: writeHeaders(user, `m14-ok-${crypto.randomUUID()}`),
      payload: { digest: p4Step2.digest, mode: "full" },
    });
    expect(retryExact.statusCode).toBe(200);
    expect(retryExact.json()).toMatchObject({
      alreadyReversed: true,
      mode: "full",
      digest: p4Step2.digest,
    });

    // 4. [Minors #12 & #15] Verify EN & PL day0.json cover EVERY blocker reason (incl. LINKED_FLOW_OCCURRENCE)
    //    and OpenAPI 3.0.3 documents 409 on GET /api/v1/imports/{id}/rollback!
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    for (const loc of ["en", "pl"] as const) {
      const day0Json = JSON.parse(
        fs.readFileSync(
          path.join(repoRoot, `apps/web/src/locales/${loc}/day0.json`),
          "utf8",
        ),
      ) as {
        day0: {
          rollback: {
            summary: Record<string, string>;
            coverageOnlyBanner: { title: string; description: string };
            confirmationsOnlyBanner: { title: string; description: string };
            coverageOnlyActionButton: string;
            reasons: Record<string, string>;
          };
        };
      };
      const rb = day0Json.day0.rollback;
      expect(rb.summary.coverageCount?.trim().length).toBeGreaterThan(0);
      expect(rb.coverageOnlyBanner.title.trim().length).toBeGreaterThan(0);
      expect(rb.coverageOnlyBanner.description).toContain("{{count}}");
      expect(rb.confirmationsOnlyBanner.title.trim().length).toBeGreaterThan(0);
      expect(rb.confirmationsOnlyBanner.description.trim().length).toBeGreaterThan(0);
      expect(rb.coverageOnlyActionButton.trim().length).toBeGreaterThan(0);
      const reasonMap = rb.reasons;
      for (const reason of IMPORT_ROLLBACK_BLOCKER_REASONS) {
        expect(typeof reasonMap[reason], `missing ${loc} label for ${reason}`).toBe(
          "string",
        );
        expect(reasonMap[reason]!.trim().length).toBeGreaterThan(0);
      }
    }

    const openapi = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, "packages/contracts/openapi.json"),
        "utf8",
      ),
    ) as {
      paths: Record<string, { get?: { responses?: Record<string, unknown> } }>;
    };
    expect(
      openapi.paths["/api/v1/imports/{id}/rollback"]?.get?.responses?.["409"],
    ).toBeDefined();
  }, 60_000);
});
