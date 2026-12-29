import crypto from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { replaceDocumentLinks } from "../../apps/api/src/documents/match.js";
import { put as putDocument } from "../../apps/api/src/documents/store.js";
import { exportAll } from "../../apps/api/src/export.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { planRollback, reverseBatch } from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { syncDetailed } from "../../apps/api/src/sync.js";
import { createKeyring, seal } from "../../apps/api/src/vault.js";
import {
  type CommitEffect,
  computeTransactionDependencyDigests,
  type EffectKind,
  lockImport,
  recordEffects,
} from "../../packages/core/src/importEffects.js";
import {
  type BankSyncProvider,
  createTxLockOrderGuard,
  type Ctx,
  detectTransfers,
  NotFoundError,
  previewReconcile,
  reconcileDetailed,
  type Scope,
} from "../../packages/core/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { ENABLE_BANKING_PROVIDER_ID } from "../../packages/providers/src/enable.js";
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
  const lines = rows.map((r) => r.join(";"));
  return [header, ...lines].join("\n");
}

describe("M3v2-07 · Capture commit effects, booking confirmations & lock hierarchy", () => {
  const baseUrl = "http://localhost:3107";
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
        openingState: input.openingState ?? "known",
        ...(input.openingState === "unknown"
          ? {}
          : { openingBalanceMinor: input.openingBalanceMinor ?? "100000" }),
        visibility: input.visibility ?? "shared",
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      account: { id: string; scopeId: string; revision: string };
    };
    return body.account;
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
      readonly fingerprint?: string | null;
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
        ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      transaction: { id: string; revision: string };
    };
    return body.transaction;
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

  it("captures strictly ['created','source_backfill'] for mixed new + source-less duplicate + skip + error import, maps row_id after error index shift, omits effects from DTO, and returns empty effects in preview", async () => {
    const user = await signUpUser("EffectsMixed");
    const acc = await createAccount(user, {
      name: "Main Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "500000",
    });

    // Existing manual transaction WITHOUT source_id and WITHOUT stored fingerprint
    const existingNoSource = await postManualTx(user, {
      accountId: acc.id,
      bookedOn: "2026-03-05",
      amountMinor: "-4500",
      payee: "Biedronka",
      title: "Groceries",
    });

    // Verify previewReconcile returns effects: [] internally
    const previewDirect = await withScope(
      user.ctx,
      (tx) =>
        previewReconcile(tx, acc.id, [
          {
            sourceId: "SRC-PREVIEW-ONLY",
            booked: "2026-03-06",
            occurred: null,
            amount: { minor: -1200n, currency: "PLN" },
            payee: "Cafe",
            title: "Latte",
          },
        ]),
      { pool: appPool },
    );
    expect(previewDirect.effects).toEqual([]);

    // Build CSV with:
    // row_index 0: ERROR row (invalid date) -> shifts valid indices!
    // row_index 1 (validIdx 0): NEW transaction
    // row_index 2 (validIdx 1): DUPLICATE of existingNoSource (now with sourceId -> source_backfill!)
    // row_index 3 (validIdx 2): row explicitly marked SKIP in commit resolutions
    const csv = makeCustomCsv([
      ["BAD-DATE", "Broken", "Invalid Row", "-10.00", "PLN", "SRC-ERR"],
      ["2026-03-06", "Orlen", "Fuel", "-150.00", "PLN", "SRC-NEW-1"],
      ["2026-03-05", "Biedronka", "Groceries", "-45.00", "PLN", "SRC-BACKFILL-1"],
      ["2026-03-07", "SkipShop", "Skip Me", "-99.00", "PLN", "SRC-SKIP-1"],
    ]);

    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user),
      payload: {
        accountId: acc.id,
        format: "csv",
        fileBase64: toBase64(csv),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as {
      status: string;
      batch: { id: string; revision: string; inputHash: string };
      summary: { errorCount: number; importCount: number; duplicateCount: number };
    };
    expect(previewBody.status).toBe("ready");
    expect(previewBody.summary.errorCount).toBe(1);
    expect("effects" in previewBody).toBe(false);

    // Commit skipping error row (row_index 0) and explicitly skipping row_index 3
    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${previewBody.batch.id}/commit`,
      headers: writeHeaders(user, `commit-mixed-${crypto.randomUUID()}`),
      payload: {
        revision: previewBody.batch.revision,
        inputHash: previewBody.batch.inputHash,
        skipErrors: true,
        resolutions: {
          "3": "skip",
        },
      },
    });
    expect(commitRes.statusCode).toBe(200);
    const commitBody = commitRes.json() as {
      batch: { id: string; status: string };
      postedIds: string[];
      duplicateIds: string[];
      skippedCount: number;
      skippedErrorCount: number;
    };
    expect(commitBody.batch.status).toBe("committed");
    expect(commitBody.postedIds).toHaveLength(1);
    expect(commitBody.duplicateIds).toEqual([existingNoSource.id]);
    expect(commitBody.skippedCount).toBe(1);
    expect(commitBody.skippedErrorCount).toBe(1);
    // HTTP DTO MUST omit internal effects
    expect("effects" in commitBody).toBe(false);

    // Inspect persisted import_effects and import_rows
    const dbState = await withScope(
      user.ctx,
      async (tx) => {
        const effectsRes = await tx.client.query<{
          id: string;
          batch_id: string;
          row_id: string | null;
          kind: EffectKind;
          transaction_id: string | null;
          pair_id: string | null;
          account_id: string | null;
          before_source_id: string | null;
          before_fingerprint: string | null;
          before_opening_minor: string | null;
          before_opening_on: string | null;
          before_opening_state: string | null;
          after_revision: string;
          after_digest: string;
        }>(
          `SELECT
             id, batch_id, row_id, kind, transaction_id, pair_id, account_id,
             before_source_id, before_fingerprint,
             before_opening_minor::text AS before_opening_minor,
             before_opening_on::text AS before_opening_on,
             before_opening_state,
             after_revision::text AS after_revision,
             after_digest
           FROM public.import_effects
           WHERE batch_id = $1::uuid
           ORDER BY kind ASC`,
          [previewBody.batch.id],
        );

        const rowsRes = await tx.client.query<{
          id: string;
          row_index: number;
          decision: string;
        }>(
          `SELECT id, row_index, decision
           FROM public.import_rows
           WHERE batch_id = $1::uuid
           ORDER BY row_index ASC`,
          [previewBody.batch.id],
        );

        const txRes = await tx.client.query<{
          id: string;
          revision: string;
          source_id: string | null;
        }>(
          `SELECT id, revision::text AS revision, source_id
           FROM public.transactions
           WHERE id = ANY($1::uuid[])`,
          [[commitBody.postedIds[0]!, existingNoSource.id]],
        );

        const scopeRes = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility
           FROM public.import_batches
           WHERE id = $1::uuid`,
          [previewBody.batch.id],
        );
        const batchScope: Scope = scopeRes.rows[0]!;

        const recomputedDigests = await computeTransactionDependencyDigests(
          tx,
          batchScope,
          [commitBody.postedIds[0]!, existingNoSource.id],
          previewBody.batch.id,
        );

        const externalConfs = await tx.client.query<{ id: string }>(
          `SELECT id
           FROM public.booking_confirmations
           WHERE transaction_id = ANY($1::uuid[])
             AND batch_id IS DISTINCT FROM $2::uuid`,
          [[commitBody.postedIds[0]!, existingNoSource.id], previewBody.batch.id],
        );

        return {
          effects: effectsRes.rows,
          rows: rowsRes.rows,
          txs: txRes.rows,
          recomputedDigests,
          externalConfirmationCount: externalConfs.rows.length,
        };
      },
      { pool: appPool },
    );

    const kinds = dbState.effects.map((e) => e.kind);
    expect(kinds.sort()).toEqual(["created", "source_backfill"]);

    const rowByIndex = new Map(dbState.rows.map((r) => [r.row_index, r]));
    const txById = new Map(dbState.txs.map((t) => [t.id, t]));

    const createdEffect = dbState.effects.find((e) => e.kind === "created")!;
    expect(createdEffect.transaction_id).toBe(commitBody.postedIds[0]);
    // Mapped to original row_index 1 (NOT 0 which was the error row!)
    expect(createdEffect.row_id).toBe(rowByIndex.get(1)!.id);
    expect(createdEffect.pair_id).toBeNull();
    expect(createdEffect.account_id).toBeNull();
    expect(createdEffect.before_source_id).toBeNull();
    expect(createdEffect.before_fingerprint).toBeNull();
    expect(createdEffect.after_revision).toBe(
      txById.get(commitBody.postedIds[0]!)!.revision,
    );
    expect(createdEffect.after_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(createdEffect.after_digest).toBe(
      dbState.recomputedDigests.get(commitBody.postedIds[0]!),
    );

    const backfillEffect = dbState.effects.find(
      (e) => e.kind === "source_backfill",
    )!;
    expect(backfillEffect.transaction_id).toBe(existingNoSource.id);
    // Mapped to original row_index 2 (NOT 1!)
    expect(backfillEffect.row_id).toBe(rowByIndex.get(2)!.id);
    expect(backfillEffect.before_source_id).toBeNull();
    expect(backfillEffect.before_fingerprint).toBeNull();
    expect(backfillEffect.after_revision).toBe(
      txById.get(existingNoSource.id)!.revision,
    );
    expect(BigInt(backfillEffect.after_revision)).toBe(2n);
    expect(backfillEffect.after_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(backfillEffect.after_digest).toBe(
      dbState.recomputedDigests.get(existingNoSource.id),
    );
    // Batch's own confirmation MUST NOT appear as a later/external dependency
    expect(dbState.externalConfirmationCount).toBe(0);
  });

  it("emits strictly one effect when two lines in the same batch share an identical sourceId (both created and source_backfill)", async () => {
    const user = await signUpUser("EffectsDupSource");
    const acc = await createAccount(user, {
      name: "Dup Source Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });

    const existingWithoutSource = await postManualTx(user, {
      accountId: acc.id,
      bookedOn: "2026-03-08",
      amountMinor: "-3000",
      payee: "Bakery",
      title: "Bread",
      fingerprint: "legacy-fp-before-backfill",
    });

    const csv = makeCustomCsv([
      ["2026-03-09", "Cinema", "Tickets", "-70.00", "PLN", "SAME-NEW-SRC"],
      ["2026-03-09", "Cinema", "Tickets", "-70.00", "PLN", "SAME-NEW-SRC"],
      ["2026-03-08", "Bakery", "Bread", "-30.00", "PLN", "SAME-BACKFILL-SRC"],
      ["2026-03-08", "Bakery", "Bread", "-30.00", "PLN", "SAME-BACKFILL-SRC"],
    ]);

    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user),
      payload: {
        accountId: acc.id,
        format: "csv",
        fileBase64: toBase64(csv),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as {
      batch: { id: string; revision: string; inputHash: string };
    };

    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${previewBody.batch.id}/commit`,
      headers: writeHeaders(user, `commit-dupsrc-${crypto.randomUUID()}`),
      payload: {
        revision: previewBody.batch.revision,
        inputHash: previewBody.batch.inputHash,
      },
    });
    expect(commitRes.statusCode).toBe(200);
    const commitBody = commitRes.json() as { postedIds: string[] };
    expect(commitBody.postedIds).toHaveLength(1);

    const effects = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          kind: EffectKind;
          transaction_id: string | null;
          row_id: string | null;
          before_fingerprint: string | null;
        }>(
          `SELECT kind, transaction_id, row_id, before_fingerprint
           FROM public.import_effects
           WHERE batch_id = $1::uuid
           ORDER BY kind ASC`,
          [previewBody.batch.id],
        );
        const rowsRes = await tx.client.query<{ id: string; row_index: number }>(
          `SELECT id, row_index
           FROM public.import_rows
           WHERE batch_id = $1::uuid
           ORDER BY row_index ASC`,
          [previewBody.batch.id],
        );
        return { effects: res.rows, rows: rowsRes.rows };
      },
      { pool: appPool },
    );

    expect(effects.effects.map((e) => e.kind)).toEqual([
      "created",
      "source_backfill",
    ]);
    expect(effects.effects[0]!.transaction_id).toBe(commitBody.postedIds[0]);
    expect(effects.effects[0]!.row_id).toBe(effects.rows[0]!.id);
    expect(effects.effects[1]!.transaction_id).toBe(existingWithoutSource.id);
    expect(effects.effects[1]!.row_id).toBe(effects.rows[2]!.id);
    expect(effects.effects[1]!.before_fingerprint).toBe(
      "legacy-fp-before-backfill",
    );
  });

  it("rolls back the entire commit (0 created transactions, batch stays in preview, backfill and opening reverted) when writing import_effects fails", async () => {
    const user = await signUpUser("EffectsFailureRollback");
    const acc = await createAccount(user, {
      name: "Atomic Checking",
      openingBalanceOn: "2026-03-10",
      openingBalanceMinor: "200000",
    });

    const existingNoSource = await postManualTx(user, {
      accountId: acc.id,
      bookedOn: "2026-03-12",
      amountMinor: "-2000",
      payee: "Pharmacy",
      title: "Vitamins",
    });

    // Includes an older row (2026-03-05 < 2026-03-10) that triggers opening rebase + a backfill row
    const csv = makeCustomCsv([
      ["2026-03-05", "Employer", "Bonus", "500.00", "PLN", "SRC-ATOMIC-NEW"],
      ["2026-03-12", "Pharmacy", "Vitamins", "-20.00", "PLN", "SRC-ATOMIC-BF"],
    ]);

    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user),
      payload: {
        accountId: acc.id,
        format: "csv",
        fileBase64: toBase64(csv),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as {
      batch: { id: string; revision: string; inputHash: string };
    };

    const failBatchId = previewBody.batch.id;

    // Install real PG trigger to simulate effect-write failure for this specific batch_id
    await adminPool.query(`
      CREATE OR REPLACE FUNCTION public.test_fail_import_effects_once()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $$
      BEGIN
        IF NEW.batch_id = '${failBatchId}'::uuid THEN
          RAISE EXCEPTION 'simulated import_effects write failure';
        END IF;
        RETURN NEW;
      END;
      $$;
      DROP TRIGGER IF EXISTS test_fail_import_effects_once_trg ON public.import_effects;
      CREATE TRIGGER test_fail_import_effects_once_trg
        BEFORE INSERT ON public.import_effects
        FOR EACH ROW
        EXECUTE FUNCTION public.test_fail_import_effects_once();
    `);

    try {
      const failedCommit = await app.inject({
        method: "POST",
        url: `/api/v1/imports/${failBatchId}/commit`,
        headers: writeHeaders(user, `commit-fail-${crypto.randomUUID()}`),
        payload: {
          revision: previewBody.batch.revision,
          inputHash: previewBody.batch.inputHash,
          acceptOpeningChange: true,
        },
      });
      expect(failedCommit.statusCode).toBeGreaterThanOrEqual(500);

      // Verify EVERYTHING rolled back cleanly
      const afterFail = await withScope(
        user.ctx,
        async (tx) => {
          const txCount = await tx.client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt
             FROM public.transactions
             WHERE account_id = $1::uuid
               AND id <> $2::uuid`,
            [acc.id, existingNoSource.id],
          );
          const existingRow = await tx.client.query<{
            source_id: string | null;
            revision: string;
          }>(
            `SELECT source_id, revision::text AS revision
             FROM public.transactions
             WHERE id = $1::uuid`,
            [existingNoSource.id],
          );
          const batchRow = await tx.client.query<{
            status: string;
            committed_at: Date | null;
            revision: string;
          }>(
            `SELECT status, committed_at, revision::text AS revision
             FROM public.import_batches
             WHERE id = $1::uuid`,
            [failBatchId],
          );
          const accRow = await tx.client.query<{
            opening_balance_minor: string;
            opening_balance_on: string;
            revision: string;
          }>(
            `SELECT
               opening_balance_minor::text AS opening_balance_minor,
               opening_balance_on::text AS opening_balance_on,
               revision::text AS revision
             FROM public.accounts
             WHERE id = $1::uuid`,
            [acc.id],
          );
          const effCount = await tx.client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt
             FROM public.import_effects
             WHERE batch_id = $1::uuid`,
            [failBatchId],
          );
          const confCount = await tx.client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt
             FROM public.booking_confirmations
             WHERE batch_id = $1::uuid`,
            [failBatchId],
          );
          return {
            newTxCount: Number(txCount.rows[0]!.cnt),
            existingSourceId: existingRow.rows[0]!.source_id,
            existingRevision: existingRow.rows[0]!.revision,
            batchStatus: batchRow.rows[0]!.status,
            batchCommittedAt: batchRow.rows[0]!.committed_at,
            batchRevision: batchRow.rows[0]!.revision,
            openingMinor: accRow.rows[0]!.opening_balance_minor,
            openingOn: String(accRow.rows[0]!.opening_balance_on).slice(0, 10),
            accRevision: accRow.rows[0]!.revision,
            effectCount: Number(effCount.rows[0]!.cnt),
            confirmationCount: Number(confCount.rows[0]!.cnt),
          };
        },
        { pool: appPool },
      );

      expect(afterFail).toEqual({
        newTxCount: 0,
        existingSourceId: null,
        existingRevision: existingNoSource.revision,
        batchStatus: "preview",
        batchCommittedAt: null,
        batchRevision: previewBody.batch.revision,
        openingMinor: "200000",
        openingOn: "2026-03-10",
        accRevision: acc.revision,
        effectCount: 0,
        confirmationCount: 0,
      });
    } finally {
      await adminPool.query(`
        DROP TRIGGER IF EXISTS test_fail_import_effects_once_trg ON public.import_effects;
        DROP FUNCTION IF EXISTS public.test_fail_import_effects_once();
      `);
    }
  });

  it("records 'proposal' effects for transfer proposals and 'opening' effects with pre-change opening state/minor/on and final account revision", async () => {
    const user = await signUpUser("EffectsProposalOpening");
    const accA = await createAccount(user, {
      name: "Checking A",
      openingBalanceOn: "2026-03-10",
      openingBalanceMinor: "450000",
    });
    const accB = await createAccount(user, {
      name: "Savings B",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });

    // Seed an outflow on accB (-100.00 PLN) so an incoming +98.00 PLN on accA
    // creates a fee-bearing transfer proposal (status = 'proposed')!
    await postManualTx(user, {
      accountId: accB.id,
      bookedOn: "2026-03-05",
      amountMinor: "-10000",
      payee: "Own Transfer",
      title: "To Checking A",
    });

    // Incoming row on accA is on 2026-03-05 (< opening_balance_on 2026-03-10) -> triggers BOTH opening rebase AND transfer proposal!
    const csv = makeCustomCsv([
      ["2026-03-05", "Own Transfer", "From Savings B", "98.00", "PLN", "SRC-PROP-1"],
    ]);

    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user),
      payload: {
        accountId: accA.id,
        format: "csv",
        fileBase64: toBase64(csv),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as {
      batch: { id: string; revision: string; inputHash: string };
    };

    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${previewBody.batch.id}/commit`,
      headers: writeHeaders(user, `commit-prop-open-${crypto.randomUUID()}`),
      payload: {
        revision: previewBody.batch.revision,
        inputHash: previewBody.batch.inputHash,
        acceptOpeningChange: true,
      },
    });
    expect(commitRes.statusCode).toBe(200);
    const commitBody = commitRes.json() as {
      postedIds: string[];
      transferPairs: Array<{ id: string; status: string; revision: string }>;
      opening: {
        accountRevision: string;
        state: string;
        on: string;
        minor: string | null;
        changed: boolean;
      };
    };
    expect(commitBody.transferPairs).toHaveLength(1);
    expect(commitBody.transferPairs[0]!.status).toBe("proposed");
    expect(commitBody.opening.changed).toBe(true);

    const effects = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          kind: EffectKind;
          transaction_id: string | null;
          pair_id: string | null;
          account_id: string | null;
          before_opening_minor: string | null;
          before_opening_on: string | null;
          before_opening_state: string | null;
          after_revision: string;
          after_digest: string;
        }>(
          `SELECT
             kind, transaction_id, pair_id, account_id,
             before_opening_minor::text AS before_opening_minor,
             before_opening_on::text AS before_opening_on,
             before_opening_state,
             after_revision::text AS after_revision,
             after_digest
           FROM public.import_effects
           WHERE batch_id = $1::uuid
           ORDER BY kind ASC`,
          [previewBody.batch.id],
        );
        return res.rows;
      },
      { pool: appPool },
    );

    expect(effects.map((e) => e.kind)).toEqual(["created", "opening", "proposal"]);

    const proposalEffect = effects.find((e) => e.kind === "proposal")!;
    expect(proposalEffect.pair_id).toBe(commitBody.transferPairs[0]!.id);
    expect(proposalEffect.transaction_id).toBeNull();
    expect(proposalEffect.account_id).toBeNull();
    expect(proposalEffect.after_revision).toBe(
      commitBody.transferPairs[0]!.revision,
    );
    expect(proposalEffect.after_digest).toMatch(/^[0-9a-f]{64}$/);

    const openingEffect = effects.find((e) => e.kind === "opening")!;
    expect(openingEffect.account_id).toBe(accA.id);
    expect(openingEffect.transaction_id).toBeNull();
    expect(openingEffect.pair_id).toBeNull();
    expect(openingEffect.before_opening_state).toBe("known");
    expect(openingEffect.before_opening_minor).toBe("450000");
    expect(String(openingEffect.before_opening_on).slice(0, 10)).toBe(
      "2026-03-10",
    );
    expect(openingEffect.after_revision).toBe(commitBody.opening.accountRevision);
    expect(BigInt(openingEffect.after_revision)).toBe(2n);
    expect(openingEffect.after_digest).toMatch(/^[0-9a-f]{64}$/);

    // Also verify unknown -> known opening transition records before_opening_state = 'unknown', before_opening_minor = null
    const unknownAcc = await createAccount(user, {
      name: "Unknown Opening Acc",
      openingBalanceOn: "2026-03-01",
      openingState: "unknown",
    });
    const csvUnk = makeCustomCsv([
      ["2026-03-02", "Shop", "Item", "-10.00", "PLN", "SRC-UNK-1"],
    ]);
    const prevUnk = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user),
      payload: {
        accountId: unknownAcc.id,
        format: "csv",
        fileBase64: toBase64(csvUnk),
        mapping: CUSTOM_CSV_MAPPING,
        openingAnchor: { kind: "before", day: "2026-03-01", minor: "100000" },
      },
    });
    expect(prevUnk.statusCode).toBe(200);
    const prevUnkBody = prevUnk.json() as {
      batch: { id: string; revision: string; inputHash: string };
    };
    const commitUnk = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${prevUnkBody.batch.id}/commit`,
      headers: writeHeaders(user, `commit-unk-${crypto.randomUUID()}`),
      payload: {
        revision: prevUnkBody.batch.revision,
        inputHash: prevUnkBody.batch.inputHash,
        openingAnchor: { kind: "before", day: "2026-03-01", minor: "100000" },
        acceptOpeningChange: true,
      },
    });
    expect(commitUnk.statusCode).toBe(200);

    const unkOpeningEffect = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          before_opening_state: string | null;
          before_opening_minor: string | null;
          before_opening_on: string | null;
          after_revision: string;
        }>(
          `SELECT
             before_opening_state,
             before_opening_minor::text AS before_opening_minor,
             before_opening_on::text AS before_opening_on,
             after_revision::text AS after_revision
           FROM public.import_effects
           WHERE batch_id = $1::uuid AND kind = 'opening'`,
          [prevUnkBody.batch.id],
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
    expect(unkOpeningEffect).toMatchObject({
      before_opening_state: "unknown",
      before_opening_minor: null,
      after_revision: "2",
    });
    expect(String(unkOpeningEffect.before_opening_on).slice(0, 10)).toBe(
      "2026-03-01",
    );
  });

  it("writes booking_confirmations with batch_id=NULL for standalone /reconcile and PSD2 sync even with zero amount/field changes, idempotently across overlap retries, and invalidates prior batch dependency digest", async () => {
    const user = await signUpUser("EffectsConfirmations");
    const acc = await createAccount(user, {
      name: "Sync Confirm Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "300000",
    });

    // Commit Batch 1 creating two transactions with source_ids
    const csv = makeCustomCsv([
      ["2026-03-10", "Allegro", "Order 1", "-85.00", "PLN", "BANK-REC-1"],
      ["2026-03-11", "Rossmann", "Order 2", "-42.50", "PLN", "BANK-PSD2-2"],
    ]);
    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user),
      payload: {
        accountId: acc.id,
        format: "csv",
        fileBase64: toBase64(csv),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as {
      batch: { id: string; revision: string; inputHash: string };
    };
    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${previewBody.batch.id}/commit`,
      headers: writeHeaders(user, `commit-b1-${crypto.randomUUID()}`),
      payload: {
        revision: previewBody.batch.revision,
        inputHash: previewBody.batch.inputHash,
      },
    });
    expect(commitRes.statusCode).toBe(200);
    const commitBody = commitRes.json() as { postedIds: string[] };
    const [txRecId, txPsd2Id] = commitBody.postedIds as [string, string];

    const beforeState = await withScope(
      user.ctx,
      async (tx) => {
        const effRes = await tx.client.query<{
          transaction_id: string;
          after_digest: string;
        }>(
          `SELECT transaction_id, after_digest
           FROM public.import_effects
           WHERE batch_id = $1::uuid AND kind = 'created'`,
          [previewBody.batch.id],
        );
        const scopeRes = await tx.client.query<Scope>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility
           FROM public.accounts
           WHERE id = $1::uuid`,
          [acc.id],
        );
        return {
          digestByTx: new Map(
            effRes.rows.map((r) => [r.transaction_id, r.after_digest]),
          ),
          scope: scopeRes.rows[0]!,
        };
      },
      { pool: appPool },
    );

    // 1. Standalone POST /api/v1/reconcile (NO batchId) matching txRecId with ZERO changes
    for (let attempt = 0; attempt < 2; attempt++) {
      const recRes = await app.inject({
        method: "POST",
        url: "/api/v1/reconcile",
        headers: writeHeaders(user, `rec-standalone-${attempt}-${crypto.randomUUID()}`),
        payload: {
          accountId: acc.id,
          source: "manual_reconcile",
          rows: [
            {
              sourceId: "BANK-REC-1",
              bookedOn: "2026-03-10",
              amountMinor: "-8500",
              currency: "PLN",
              payee: "Allegro",
              title: "Order 1",
            },
          ],
        },
      });
      expect(recRes.statusCode).toBe(200);
      const recBody = recRes.json() as { duplicateIds: string[] };
      expect(recBody.duplicateIds).toEqual([txRecId]);
      // HTTP /reconcile DTO omits internal effects
      expect("effects" in recBody).toBe(false);
    }

    // 2. Seed an active Enable Banking connection + link and run PSD2 syncDetailed TWICE (overlap)
    const connId = crypto.randomUUID();
    const remoteUid = `remote-uid-${crypto.randomUUID()}`;
    await withScope(
      user.ctx,
      async (tx) => {
        const envelope = await seal(
          tx,
          beforeState.scope,
          connId,
          new Uint8Array(
            Buffer.from(
              JSON.stringify({
                v: 1,
                provider: ENABLE_BANKING_PROVIDER_ID,
                sessionId: "sess-confirm-1",
                aspspName: "mBank",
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
             connected_by_user_id, provider, aspsp_name, aspsp_country,
             psu_type, status, valid_until,
             session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
             $6::uuid, 'enable_banking', 'mBank', 'PL',
             'personal', 'active', '2026-09-01T00:00:00.000Z'::timestamptz,
             $7::uuid, $8::integer, $9::bytea, $10::bytea, $11::bytea
           )`,
          [
            connId,
            beforeState.scope.workspace_id,
            beforeState.scope.scope_id,
            beforeState.scope.owner_user_id,
            beforeState.scope.visibility,
            user.userId,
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
             account_name, currency, active
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, $6::text, $7::uuid,
             'Sync Confirm Checking', 'PLN', true
           )`,
          [
            beforeState.scope.workspace_id,
            beforeState.scope.scope_id,
            beforeState.scope.owner_user_id,
            beforeState.scope.visibility,
            connId,
            remoteUid,
            acc.id,
          ],
        );
      },
      { pool: appPool },
    );

    const mockProvider: BankSyncProvider = {
      async begin() {
        throw new Error("not used in pull sync test");
      },
      async complete() {
        throw new Error("not used in pull sync test");
      },
      async pull() {
        return {
          rows: [
            {
              sourceId: "BANK-PSD2-2",
              booked: "2026-03-11",
              occurred: null,
              amount: { minor: -4250n, currency: "PLN" },
              payee: "Rossmann",
              title: "Order 2",
            },
          ],
          next: null,
          pendingCount: 0,
          balance: { minor: 287250n, currency: "PLN" },
        };
      },
      async revoke() {
        // noop
      },
    };

    for (let pass = 0; pass < 2; pass++) {
      const syncRes = await syncDetailed(
        user.ctx,
        { id: connId, provider: ENABLE_BANKING_PROVIDER_ID },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: mockProvider,
          now: () => new Date("2026-03-12T10:00:00.000Z"),
        },
      );
      expect(syncRes.bookedCount).toBe(0);
      expect(syncRes.duplicateCount).toBe(1);
    }

    // Verify DB state: both txRecId and txPsd2Id still have revision = 1 (zero changes to tx),
    // yet BOTH have strictly 1 booking_confirmations row with batch_id = NULL,
    // AND recomputing their dependency digests (excluding Batch 1) now differs from Batch 1's after_digest!
    const afterConfirm = await withScope(
      user.ctx,
      async (tx) => {
        const txRevs = await tx.client.query<{ id: string; revision: string }>(
          `SELECT id, revision::text AS revision
           FROM public.transactions
           WHERE id = ANY($1::uuid[])`,
          [[txRecId, txPsd2Id]],
        );
        const confs = await tx.client.query<{
          transaction_id: string;
          batch_id: string | null;
          source: string;
          source_ref: string;
        }>(
          `SELECT transaction_id, batch_id, source, source_ref
           FROM public.booking_confirmations
           WHERE transaction_id = ANY($1::uuid[])
           ORDER BY source ASC`,
          [[txRecId, txPsd2Id]],
        );
        const newDigests = await computeTransactionDependencyDigests(
          tx,
          beforeState.scope,
          [txRecId, txPsd2Id],
          previewBody.batch.id,
        );
        return {
          revs: new Map(txRevs.rows.map((r) => [r.id, r.revision])),
          confs: confs.rows,
          newDigests,
        };
      },
      { pool: appPool },
    );

    expect(afterConfirm.revs.get(txRecId)).toBe("1");
    expect(afterConfirm.revs.get(txPsd2Id)).toBe("1");
    expect(afterConfirm.confs).toEqual([
      {
        transaction_id: txPsd2Id,
        batch_id: null,
        source: ENABLE_BANKING_PROVIDER_ID,
        source_ref: "BANK-PSD2-2",
      },
      {
        transaction_id: txRecId,
        batch_id: null,
        source: "manual_reconcile",
        source_ref: "BANK-REC-1",
      },
    ]);
    expect(afterConfirm.newDigests.get(txRecId)).not.toBe(
      beforeState.digestByTx.get(txRecId),
    );
    expect(afterConfirm.newDigests.get(txPsd2Id)).not.toBe(
      beforeState.digestByTx.get(txPsd2Id),
    );
  });

  it("enforces lockImport hierarchy (accounts FOR SHARE vs FOR UPDATE) and round-trips import_effects & booking_confirmations through export + restore", async () => {
    const user = await signUpUser("EffectsLockRestore");
    const acc = await createAccount(user, {
      name: "Lock & Export Acc",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });

    const csv = makeCustomCsv([
      ["2026-03-02", "Lidl", "Food", "-25.00", "PLN", "SRC-LOCK-1"],
    ]);
    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user),
      payload: {
        accountId: acc.id,
        format: "csv",
        fileBase64: toBase64(csv),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as {
      batch: { id: string; revision: string; inputHash: string };
    };

    // 1. Missing batch -> NotFoundError
    await expect(
      withScope(
        user.ctx,
        (tx) => lockImport(tx, crypto.randomUUID(), false),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(NotFoundError);

    // 2. lockImport(tx, batchId, false) acquires accounts FOR SHARE (concurrent FOR SHARE NOWAIT succeeds, FOR UPDATE NOWAIT blocks with 55P03)
    await withScope(
      user.ctx,
      async (tx) => {
        const locked = await lockImport(tx, previewBody.batch.id, false);
        expect(locked.accountId).toBe(acc.id);
        expect(locked.revision).toBe(1n);
        expect(locked.scope.workspace_id).toBe(user.workspaceId);

        const shareOk = await withScope(
          user.ctx,
          async (tx2) => {
            const r = await tx2.client.query<{ id: string }>(
              `SELECT id FROM public.accounts WHERE id = $1::uuid FOR SHARE NOWAIT`,
              [acc.id],
            );
            return r.rows.length;
          },
          { pool: appPool },
        );
        expect(shareOk).toBe(1);

        await expect(
          withScope(
            user.ctx,
            async (tx2) => {
              await tx2.client.query(
                `SELECT id FROM public.accounts WHERE id = $1::uuid FOR UPDATE NOWAIT`,
                [acc.id],
              );
            },
            { pool: appPool },
          ),
        ).rejects.toMatchObject({ code: "55P03" });
      },
      { pool: appPool },
    );

    // 3. lockImport(tx, batchId, true) acquires accounts FOR UPDATE immediately (concurrent FOR SHARE NOWAIT blocks with 55P03)
    await withScope(
      user.ctx,
      async (tx) => {
        const locked = await lockImport(tx, previewBody.batch.id, true);
        expect(locked.accountId).toBe(acc.id);

        await expect(
          withScope(
            user.ctx,
            async (tx2) => {
              await tx2.client.query(
                `SELECT id FROM public.accounts WHERE id = $1::uuid FOR SHARE NOWAIT`,
                [acc.id],
              );
            },
            { pool: appPool },
          ),
        ).rejects.toMatchObject({ code: "55P03" });
      },
      { pool: appPool },
    );

    // 4. Commit batch + confirm via standalone reconcile -> export -> restore into fresh workspace
    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${previewBody.batch.id}/commit`,
      headers: writeHeaders(user, `commit-exp-${crypto.randomUUID()}`),
      payload: {
        revision: previewBody.batch.revision,
        inputHash: previewBody.batch.inputHash,
      },
    });
    expect(commitRes.statusCode).toBe(200);

    const recRes = await app.inject({
      method: "POST",
      url: "/api/v1/reconcile",
      headers: writeHeaders(user, `rec-exp-${crypto.randomUUID()}`),
      payload: {
        accountId: acc.id,
        source: "reconcile_check",
        rows: [
          {
            sourceId: "SRC-LOCK-1",
            bookedOn: "2026-03-02",
            amountMinor: "-2500",
            currency: "PLN",
            payee: "Lidl",
            title: "Food",
          },
        ],
      },
    });
    expect(recRes.statusCode).toBe(200);

    // Export full archive
    const archiveBytes = await collectAsyncIterable(
      exportAll(user.ctx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        keyring,
        view: "all",
      }),
    );

    // Restore into a brand-new user workspace
    const targetUser = await signUpUser("EffectsRestoreTarget");
    const plan = await planRestore(targetUser.ctx, archiveBytes, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: true,
    });
    expect(plan.counts.import_effects).toBe(1);
    expect(plan.counts.booking_confirmations).toBe(1);

    await withScope(
      targetUser.ctx,
      (tx) =>
        restoreArchive(tx, targetUser.ctx, archiveBytes, plan.digest, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          includePrivate: true,
          includeShared: true,
          keyring,
        }),
      { pool: appPool },
    );

    const restoredCounts = await withScope(
      targetUser.ctx,
      async (tx) => {
        const eff = await tx.client.query<{ kind: string }>(
          "SELECT kind FROM public.import_effects",
        );
        const conf = await tx.client.query<{ source: string; batch_id: string | null }>(
          "SELECT source, batch_id FROM public.booking_confirmations",
        );
        return { eff: eff.rows, conf: conf.rows };
      },
      { pool: appPool },
    );
    expect(restoredCounts.eff).toEqual([{ kind: "created" }]);
    expect(restoredCounts.conf).toEqual([
      { source: "reconcile_check", batch_id: null },
    ]);

    // Also verify direct reconcileDetailed + recordEffects contract compiles and captures effects
    const directResult = await withScope(
      targetUser.ctx,
      async (tx) => {
        const accRes = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.accounts LIMIT 1",
        );
        const rec = await reconcileDetailed(tx, accRes.rows[0]!.id, [
          {
            sourceId: "DIRECT-REC-1",
            booked: "2026-03-04",
            occurred: null,
            amount: { minor: -1500n, currency: "PLN" },
            payee: "Direct Shop",
            title: "Direct Buy",
          },
        ]);
        const effs: readonly CommitEffect[] = rec.effects;
        expect(effs).toHaveLength(1);
        expect(effs[0]!.kind).toBe("created");
        return { rec, recordEffectsFn: typeof recordEffects };
      },
      { pool: appPool },
    );
    expect(directResult.recordEffectsFn).toBe("function");
  });

  it("[Block A2 C2] executes concurrent mixed backfill + duplicate confirmation + import_rows + document matching with zero 40P01 deadlocks", async () => {
    const user = await signUpUser("ConcurrentLockOrderC2");
    const acc = await createAccount(user, {
      name: "LockOrder Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "500000",
    });

    // Seed two transactions with deterministic UUID ordering so txHigh > txLow:
    // txLow has source_id (duplicate confirmation target), txHigh has NO source_id (backfill target)!
    // Previously reconcile locked txHigh FOR UPDATE first and txLow FOR SHARE later while
    // documents/match locked [txLow, txHigh] in ORDER BY id ASC FOR UPDATE -> AB-BA deadlock.
    const txLowId = "10000000-0000-4000-8000-000000000001";
    const txHighId = "f0000000-0000-4000-8000-000000000002";

    const seededScope = await withScope(
      user.ctx,
      async (tx) => {
        const scRes = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: "private" | "shared";
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility
           FROM public.accounts
           WHERE id = $1::uuid`,
          [acc.id],
        );
        const s = scRes.rows[0]!;
        await tx.client.query(
          `INSERT INTO public.transactions (
             id, workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             payee, title, source, source_id, status, posting_kind
           )
           VALUES
             ($1::uuid, $3::uuid, $4::uuid, $5::uuid, $6::text,
              $7::uuid, DATE '2026-03-05', -3000, 'PLN',
              'LockShopLow', 'Existing With Source', 'manual', 'SRC-LOCK-LOW', 'posted', 'ordinary'),
             ($2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::text,
              $7::uuid, DATE '2026-03-06', -4000, 'PLN',
              'LockShopHigh', 'Backfill Target', 'manual', NULL, 'posted', 'ordinary')`,
          [
            txLowId,
            txHighId,
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            acc.id,
          ],
        );

        // Minimal 1x1 WebP document for concurrent replaceDocumentLinks
        const webpBytes = Buffer.from(
          "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
          "base64",
        );
        const doc = await putDocument(tx, s, Readable.from([webpBytes]), {
          keyring,
          docType: "receipt",
          declaredFilename: "lock-order.webp",
          declaredMime: "image/webp",
          originalFilename: "lock-order.webp",
          capturedOn: "2026-03-06",
          currency: "PLN",
          totalMinor: 7000n,
          vendorName: "LockVendor",
          uploadedByUserId: user.userId,
        });
        return { scope: s, docId: doc };
      },
      { pool: appPool },
    );

    const deadlockErrors: unknown[] = [];

    // Run 8 concurrent waves of mixed backfill/duplicate preview+reconcile alongside
    // document matching over BOTH [txLowId, txHighId] in parallel!
    for (let wave = 0; wave < 8; wave += 1) {
      // Reset txHigh source_id to NULL before each wave so backfill actually takes FOR UPDATE
      await withScope(
        user.ctx,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions
             SET source_id = NULL, fingerprint = NULL, revision = revision + 1
             WHERE id = $1::uuid`,
            [txHighId],
          );
        },
        { pool: appPool },
      );

      const waveTasks = [
        withScope(
          user.ctx,
          async (tx) => {
            await reconcileDetailed(tx, acc.id, [
              // Reverse UUID order: backfill txHigh FIRST, duplicate txLow SECOND
              {
                sourceId: `SRC-LOCK-HIGH-${wave}`,
                booked: "2026-03-06",
                occurred: null,
                amount: { minor: -4000n, currency: "PLN" },
                payee: "LockShopHigh",
                title: "Backfill Target",
              },
              {
                sourceId: "SRC-LOCK-LOW",
                booked: "2026-03-05",
                occurred: null,
                amount: { minor: -3000n, currency: "PLN" },
                payee: "LockShopLow",
                title: "Existing With Source",
              },
            ]);
          },
          { pool: appPool },
        ),
        withScope(
          user.ctx,
          async (tx) => {
            await replaceDocumentLinks(tx, user.ctx, seededScope.docId, [
              { transactionId: txLowId, allocatedMinor: "3000" },
              { transactionId: txHighId, allocatedMinor: "4000" },
            ]);
          },
          { pool: appPool },
        ),
        app.inject({
          method: "POST",
          url: "/api/v1/imports/preview",
          headers: writeHeaders(user, `c2-prev-${wave}-${crypto.randomUUID()}`),
          payload: {
            accountId: acc.id,
            format: "csv",
            fileBase64: toBase64(
              [
                "date;payee;title;amount;currency;ref",
                `2026-03-06;LockShopHigh;Backfill Target;-40.00;PLN;SRC-LOCK-HIGH-${wave}`,
                "2026-03-05;LockShopLow;Existing With Source;-30.00;PLN;SRC-LOCK-LOW",
              ].join("\n"),
            ),
            mapping: {
              delimiter: ";",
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
            },
          },
        }),
      ];

      const settled = await Promise.allSettled(waveTasks);
      for (const outcome of settled) {
        if (outcome.status === "rejected") {
          const code =
            outcome.reason &&
            typeof outcome.reason === "object" &&
            "code" in outcome.reason
              ? String((outcome.reason as { code?: unknown }).code)
              : "";
          if (code === "40P01") {
            deadlockErrors.push(outcome.reason);
          } else if (code !== "BACKFILL_TARGET_MODIFIED") {
            throw outcome.reason;
          }
        }
      }
    }

    expect(deadlockErrors).toEqual([]);
  }, 60_000);

  it("[Block A2 C2] locks mixed high-UUID voided restore + low-UUID reconcile/backfill in one UUID-ASC pass concurrently with documents/match with zero 40P01 deadlocks", async () => {
    const user = await signUpUser("MixedRestoreReconcileLockC2");
    const acc = await createAccount(user, {
      name: "MixedLock Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "500000",
    });

    // 1. Seed a genuinely restore-eligible voided transaction via real import + full rollback
    const seedPrevRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user, `c2mix-seed-prev-${crypto.randomUUID()}`),
      payload: {
        accountId: acc.id,
        format: "csv",
        fileBase64: toBase64(
          [
            "date;payee;title;amount;currency;ref",
            "2026-03-07;MixedRestoreShop;High UUID Restore Row;-50.00;PLN;SRC-MIXED-RESTORE",
          ].join("\n"),
        ),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(seedPrevRes.statusCode).toBe(200);
    const seedPrev = seedPrevRes.json() as {
      batch: { id: string; revision: string; inputHash: string };
    };
    const seedCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${seedPrev.batch.id}/commit`,
      headers: writeHeaders(user, `c2mix-seed-com-${crypto.randomUUID()}`),
      payload: {
        revision: seedPrev.batch.revision,
        inputHash: seedPrev.batch.inputHash,
      },
    });
    expect(seedCommitRes.statusCode).toBe(200);
    const txHighRestoreId = (seedCommitRes.json() as { postedIds: string[] })
      .postedIds[0]!;

    // Full rollback voids txHighRestoreId cleanly with full rollback provenance
    await withScope(
      user.ctx,
      async (tx) => {
        const rbPlan = await planRollback(tx, seedPrev.batch.id);
        expect(rbPlan.blocked).toEqual([]);
        await reverseBatch(tx, user.ctx, seedPrev.batch.id, rbPlan.digest, "full");
      },
      { pool: appPool },
    );

    // 2. Seed two strictly lower-UUID transactions:
    //    txLowBackfillId < txLowDupId < txHighRestoreId
    const txLowBackfillId = "00000000-0000-4000-8000-000000000011";
    const txLowDupId = "00000000-0000-4000-8000-000000000012";
    expect(txLowBackfillId < txHighRestoreId.toLowerCase()).toBe(true);
    expect(txLowDupId < txHighRestoreId.toLowerCase()).toBe(true);

    const seededDocs = await withScope(
      user.ctx,
      async (tx) => {
        const scRes = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: "private" | "shared";
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility
           FROM public.accounts
           WHERE id = $1::uuid`,
          [acc.id],
        );
        const s = scRes.rows[0]!;
        await tx.client.query(
          `INSERT INTO public.transactions (
             id, workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             payee, title, source, source_id, status, posting_kind
           )
           VALUES
             ($1::uuid, $3::uuid, $4::uuid, $5::uuid, $6::text,
              $7::uuid, DATE '2026-03-05', -4000, 'PLN',
              'MixedLowBackfill', 'Low UUID Backfill Target', 'manual', NULL, 'posted', 'ordinary'),
             ($2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::text,
              $7::uuid, DATE '2026-03-06', -3000, 'PLN',
              'MixedLowDup', 'Low UUID Dup Target', 'manual', 'SRC-MIXED-DUP', 'posted', 'ordinary')`,
          [
            txLowBackfillId,
            txLowDupId,
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            acc.id,
          ],
        );

        const webpBytes = Buffer.from(
          "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
          "base64",
        );
        const doc1 = await putDocument(tx, s, Readable.from([webpBytes]), {
          keyring,
          docType: "receipt",
          declaredFilename: "mixed-lock-1.webp",
          declaredMime: "image/webp",
          originalFilename: "mixed-lock-1.webp",
          capturedOn: "2026-03-07",
          currency: "PLN",
          totalMinor: 12000n,
          vendorName: "MixedVendor1",
          uploadedByUserId: user.userId,
        });
        const doc2 = await putDocument(tx, s, Readable.from([webpBytes]), {
          keyring,
          docType: "receipt",
          declaredFilename: "mixed-lock-2.webp",
          declaredMime: "image/webp",
          originalFilename: "mixed-lock-2.webp",
          capturedOn: "2026-03-07",
          currency: "PLN",
          totalMinor: 12000n,
          vendorName: "MixedVendor2",
          uploadedByUserId: user.userId,
        });
        return { doc1, doc2 };
      },
      { pool: appPool },
    );

    const deadlockErrors: unknown[] = [];
    let lastCommittedBatchId: string | null = null;

    // Run 6 concurrent waves where mixed restore (txHighRestoreId) + backfill (txLowBackfillId)
    // + duplicate (txLowDupId) commits in parallel with replaceDocumentLinks locking [low, high]!
    for (let wave = 0; wave < 6; wave += 1) {
      // Unlink docs and roll back prior wave's batch cleanly so every wave genuinely restores txHighRestoreId
      await withScope(
        user.ctx,
        async (tx) => {
          await replaceDocumentLinks(tx, user.ctx, seededDocs.doc1, []);
          await replaceDocumentLinks(tx, user.ctx, seededDocs.doc2, []);
        },
        { pool: appPool },
      );
      if (lastCommittedBatchId !== null) {
        const batchToReverse = lastCommittedBatchId;
        await withScope(
          user.ctx,
          async (tx) => {
            const plan = await planRollback(tx, batchToReverse);
            expect(plan.blocked).toEqual([]);
            await reverseBatch(tx, user.ctx, batchToReverse, plan.digest, "full");
          },
          { pool: appPool },
        );
      }

      const waveSourceId = `SRC-MIXED-BF-${wave}`;
      const mixedPrevRes = await app.inject({
        method: "POST",
        url: "/api/v1/imports/preview",
        headers: writeHeaders(user, `c2mix-prev-${wave}-${crypto.randomUUID()}`),
        payload: {
          accountId: acc.id,
          format: "csv",
          fileBase64: toBase64(
            [
              "date;payee;title;amount;currency;ref",
              // High UUID voided restore row FIRST, low UUID backfill & duplicate rows AFTER
              "2026-03-07;MixedRestoreShop;High UUID Restore Row;-50.00;PLN;SRC-MIXED-RESTORE",
              `2026-03-05;MixedLowBackfill;Low UUID Backfill Target;-40.00;PLN;${waveSourceId}`,
              "2026-03-06;MixedLowDup;Low UUID Dup Target;-30.00;PLN;SRC-MIXED-DUP",
            ].join("\n"),
          ),
          mapping: CUSTOM_CSV_MAPPING,
        },
      });
      expect(mixedPrevRes.statusCode).toBe(200);
      const mixedPrev = mixedPrevRes.json() as {
        batch: { id: string; revision: string; inputHash: string };
        rows: Array<{
          rowIndex: number;
          voidedSource: {
            eligible: boolean;
            effectId: string | null;
            expectedRevision: string | null;
          } | null;
        }>;
      };
      expect(mixedPrev.rows[0]!.voidedSource?.eligible).toBe(true);

      const [commitOutcome, doc1Outcome, doc2Outcome] = await Promise.allSettled([
        app.inject({
          method: "POST",
          url: `/api/v1/imports/${mixedPrev.batch.id}/commit`,
          headers: writeHeaders(user, `c2mix-com-${wave}-${crypto.randomUUID()}`),
          payload: {
            revision: mixedPrev.batch.revision,
            inputHash: mixedPrev.batch.inputHash,
            restores: [
              {
                rowIndex: 0,
                effectId: mixedPrev.rows[0]!.voidedSource!.effectId!,
                expectedRevision: mixedPrev.rows[0]!.voidedSource!.expectedRevision!,
              },
            ],
          },
        }),
        withScope(
          user.ctx,
          (tx) =>
            replaceDocumentLinks(tx, user.ctx, seededDocs.doc1, [
              { transactionId: txLowBackfillId, allocatedMinor: "4000" },
              { transactionId: txHighRestoreId, allocatedMinor: "5000" },
            ]),
          { pool: appPool },
        ),
        withScope(
          user.ctx,
          (tx) =>
            replaceDocumentLinks(tx, user.ctx, seededDocs.doc2, [
              { transactionId: txLowDupId, allocatedMinor: "3000" },
              { transactionId: txHighRestoreId, allocatedMinor: "5000" },
            ]),
          { pool: appPool },
        ),
      ]);

      for (const outcome of [doc1Outcome, doc2Outcome]) {
        if (outcome.status === "rejected") {
          const code =
            outcome.reason &&
            typeof outcome.reason === "object" &&
            "code" in outcome.reason
              ? String((outcome.reason as { code?: unknown }).code)
              : "";
          if (code === "40P01") {
            deadlockErrors.push(outcome.reason);
          } else if (
            code !== "TRANSACTION_VOIDED" &&
            code !== "LINK_ALLOCATION_EXCEEDS_TRANSACTION"
          ) {
            throw outcome.reason;
          }
        }
      }

      expect(commitOutcome.status).toBe("fulfilled");
      if (commitOutcome.status === "fulfilled") {
        expect(commitOutcome.value.statusCode, commitOutcome.value.body).toBe(200);
        const commitBody = commitOutcome.value.json() as {
          restoredIds: string[];
          duplicateIds: string[];
        };
        expect(commitBody.restoredIds).toEqual([txHighRestoreId]);
        expect(commitBody.duplicateIds).toEqual(
          expect.arrayContaining([txLowBackfillId, txLowDupId]),
        );
        lastCommittedBatchId = mixedPrev.batch.id;
      }

      // Verify consistent final ledger state after each wave
      const finalRows = await withScope(
        user.ctx,
        async (tx) => {
          const res = await tx.client.query<{
            id: string;
            status: string;
            source_id: string | null;
          }>(
            `SELECT id, status, source_id
             FROM public.transactions
             WHERE id = ANY($1::uuid[])
             ORDER BY id ASC`,
            [[txLowBackfillId, txLowDupId, txHighRestoreId]],
          );
          return res.rows;
        },
        { pool: appPool },
      );
      expect(finalRows).toEqual([
        { id: txLowBackfillId, status: "posted", source_id: waveSourceId },
        { id: txLowDupId, status: "posted", source_id: "SRC-MIXED-DUP" },
        { id: txHighRestoreId, status: "posted", source_id: "SRC-MIXED-RESTORE" },
      ]);
    }

    expect(deadlockErrors).toEqual([]);
  }, 60_000);

  it("[Block A2 C2 TOCTOU Guard] enforces monotonic TxLockOrderGuard in reconcileDetailed (409 IMPORT_COMMIT_RETRY_REQUIRED) and detectTransfers (skips unheld lower-UUID candidates while pairing pre-locked and higher-UUID candidates)", async () => {
    const user = await signUpUser("TxLockOrderGuardC2");
    const accA = await createAccount(user, {
      name: "Guard Account A",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "500000",
    });
    const accB = await createAccount(user, {
      name: "Guard Account B",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "500000",
    });

    // Deterministic UUID ordering:
    // txLow < txPreLockedLow < txHigh < txSeedLow < txSeedPreLocked < txSeedHigher < txUnheldHigher < txHigher
    const txLowId = "10000000-0000-4000-8000-0000000000a1";
    const txUnheldLowId = "10000000-0000-4000-8000-0000000000d0";
    const txPreLockedLowId = "20000000-0000-4000-8000-0000000000d2";
    const txHighId = "80000000-0000-4000-8000-0000000000b2";
    const txSeedLowMatchId = "80000000-0000-4000-8000-0000000000d1";
    const txSeedPreLockedMatchId = "80000000-0000-4000-8000-0000000000d3";
    const txSeedHigherMatchId = "80000000-0000-4000-8000-0000000000d5";
    const txUnheldHigherId = "e0000000-0000-4000-8000-0000000000d6";
    const txHigherId = "f0000000-0000-4000-8000-0000000000c3";

    const scopeInfo = await withScope(
      user.ctx,
      async (tx) => {
        const scRes = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: "private" | "shared";
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility
           FROM public.accounts
           WHERE id = $1::uuid`,
          [accA.id],
        );
        const s = scRes.rows[0]!;
        await tx.client.query(
          `INSERT INTO public.transactions (
             id, workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             payee, title, source, source_id, status, posting_kind
           )
           VALUES
             ($1::uuid, $10::uuid, $11::uuid, $12::uuid, $13::text,
              $14::uuid, DATE '2026-03-05', -1100, 'PLN',
              'GuardLow', 'Reconcile Low', 'manual', NULL, 'posted', 'ordinary'),
             ($2::uuid, $10::uuid, $11::uuid, $12::uuid, $13::text,
              $14::uuid, DATE '2026-03-06', -2200, 'PLN',
              'GuardHigh', 'Reconcile High', 'manual', NULL, 'posted', 'ordinary'),
             ($3::uuid, $10::uuid, $11::uuid, $12::uuid, $13::text,
              $14::uuid, DATE '2026-03-07', -3300, 'PLN',
              'GuardHigher', 'Reconcile Higher', 'manual', NULL, 'posted', 'ordinary'),
             ($4::uuid, $10::uuid, $11::uuid, $12::uuid, $13::text,
              $14::uuid, DATE '2026-04-05', -10000, 'PLN',
              'TfOut1', 'Transfer Out 1', 'manual', NULL, 'posted', 'ordinary'),
             ($5::uuid, $10::uuid, $11::uuid, $12::uuid, $13::text,
              $15::uuid, DATE '2026-04-05', 10000, 'PLN',
              'TfIn1', 'Transfer In 1 (Unheld Low)', 'manual', NULL, 'posted', 'ordinary'),
             ($6::uuid, $10::uuid, $11::uuid, $12::uuid, $13::text,
              $14::uuid, DATE '2026-04-12', -20000, 'PLN',
              'TfOut2', 'Transfer Out 2', 'manual', NULL, 'posted', 'ordinary'),
             ($7::uuid, $10::uuid, $11::uuid, $12::uuid, $13::text,
              $15::uuid, DATE '2026-04-12', 20000, 'PLN',
              'TfIn2', 'Transfer In 2 (Pre-Locked Low)', 'manual', NULL, 'posted', 'ordinary'),
             ($8::uuid, $10::uuid, $11::uuid, $12::uuid, $13::text,
              $14::uuid, DATE '2026-04-20', -30000, 'PLN',
              'TfOut3', 'Transfer Out 3', 'manual', NULL, 'posted', 'ordinary'),
             ($9::uuid, $10::uuid, $11::uuid, $12::uuid, $13::text,
              $15::uuid, DATE '2026-04-20', 30000, 'PLN',
              'TfIn3', 'Transfer In 3 (Unheld Higher)', 'manual', NULL, 'posted', 'ordinary')`,
          [
            txLowId,
            txHighId,
            txHigherId,
            txSeedLowMatchId,
            txUnheldLowId,
            txSeedPreLockedMatchId,
            txPreLockedLowId,
            txSeedHigherMatchId,
            txUnheldHigherId,
            s.workspace_id,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            accA.id,
            accB.id,
          ],
        );
        return { workspaceId: s.workspace_id, scopeId: s.scope_id };
      },
      { pool: appPool },
    );

    // 1. Hold FOR UPDATE locks on BOTH txLowId and txUnheldLowId from a second connection
    //    so any attempted out-of-order lock on either row would block instead of completing immediately!
    let notifyLocked!: () => void;
    const holderLocked = new Promise<void>((resolve) => {
      notifyLocked = resolve;
    });
    let releaseHolder!: () => void;
    const waitRelease = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });

    const lockHolderPromise = withScope(
      user.ctx,
      async (tx) => {
        await tx.client.query(
          `SELECT id
           FROM public.transactions
           WHERE id = ANY($1::uuid[])
           ORDER BY id ASC
           FOR UPDATE`,
          [[txLowId, txUnheldLowId]],
        );
        notifyLocked();
        await waitRelease;
      },
      { pool: appPool },
    );

    await holderLocked;

    try {
      // 1a. reconcileDetailed with txLockGuard holding maxLockedId = txHighId and unheld txLowId < txHighId
      //     MUST fail fast with 409 IMPORT_COMMIT_RETRY_REQUIRED BEFORE touching any lock on txLowId!
      const recAbortGuard = createTxLockOrderGuard([txHighId]);
      await expect(
        withScope(
          user.ctx,
          (tx) =>
            reconcileDetailed(
              tx,
              accA.id,
              [
                {
                  sourceId: "SRC-GUARD-LOW",
                  booked: "2026-03-05",
                  occurred: null,
                  amount: { minor: -1100n, currency: "PLN" },
                  payee: "GuardLow",
                  title: "Reconcile Low",
                },
              ],
              { txLockGuard: recAbortGuard, detectTransfers: false },
            ),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "IMPORT_COMMIT_RETRY_REQUIRED",
      });

      // 1b. reconcileDetailed targeting txHigherId (> maxLockedId) SUCCEEDS and advances guard monotonically!
      const recHigherGuard = createTxLockOrderGuard([txHighId]);
      const higherRes = await withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(
            tx,
            accA.id,
            [
              {
                sourceId: "SRC-GUARD-HIGHER",
                booked: "2026-03-07",
                occurred: null,
                amount: { minor: -3300n, currency: "PLN" },
                payee: "GuardHigher",
                title: "Reconcile Higher",
              },
            ],
            { txLockGuard: recHigherGuard, detectTransfers: false },
          ),
        { pool: appPool },
      );
      expect(higherRes.duplicateIds).toEqual([txHigherId]);
      expect(recHigherGuard.lockedIds.has(txHigherId.toLowerCase())).toBe(true);
      expect(recHigherGuard.lockedModes.get(txHigherId.toLowerCase())).toBe("update");
      expect(recHigherGuard.maxLockedId).toBe(txHigherId.toLowerCase());

      // 1c. Lock-strength hardening: a guard holding ONLY "share" on txHighId MUST NOT
      //     silently skip FOR UPDATE or attempt a FOR SHARE -> FOR UPDATE upgrade when
      //     reconcileDetailed needs FOR UPDATE for backfill -> rejects 409 IMPORT_COMMIT_RETRY_REQUIRED!
      const shareOnlyGuard = createTxLockOrderGuard([txHighId], "share");
      await expect(
        withScope(
          user.ctx,
          (tx) =>
            reconcileDetailed(
              tx,
              accA.id,
              [
                {
                  sourceId: "SRC-GUARD-HIGH-UPGRADE",
                  booked: "2026-03-06",
                  occurred: null,
                  amount: { minor: -2200n, currency: "PLN" },
                  payee: "GuardHigh",
                  title: "Reconcile High",
                },
              ],
              { txLockGuard: shareOnlyGuard, detectTransfers: false },
            ),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "IMPORT_COMMIT_RETRY_REQUIRED",
      });

      // 2. detectTransfers with txLockGuard holding [txPreLockedLow, txSeedLowMatch, txSeedPreLockedMatch, txSeedHigherMatch]
      //    (maxLockedId = txSeedHigherMatch):
      //    - MUST SKIP (txSeedLowMatch <-> txUnheldLowId) because txUnheldLowId < maxLockedId is unheld (proving zero block on lockHolder!)
      //    - MUST STILL pair (txSeedPreLockedMatch <-> txPreLockedLowId) because txPreLockedLowId is already in lockedIds!
      //    - MUST STILL pair (txSeedHigherMatch <-> txUnheldHigherId) because txUnheldHigherId > maxLockedId, advancing maxLockedId!
      const tfGuard = createTxLockOrderGuard([
        txPreLockedLowId,
        txSeedLowMatchId,
        txSeedPreLockedMatchId,
        txSeedHigherMatchId,
      ]);
      const createdPairs = await withScope(
        user.ctx,
        (tx) =>
          detectTransfers(tx, scopeInfo, {
            seedTransactionIds: [
              txSeedLowMatchId,
              txSeedPreLockedMatchId,
              txSeedHigherMatchId,
            ],
            txLockGuard: tfGuard,
          }),
        { pool: appPool },
      );

      expect(createdPairs).toHaveLength(2);
      expect(
        createdPairs.map((p) => `${p.leftTransactionId}|${p.rightTransactionId}`).sort(),
      ).toEqual(
        [
          `${txSeedPreLockedMatchId}|${txPreLockedLowId}`,
          `${txSeedHigherMatchId}|${txUnheldHigherId}`,
        ].sort(),
      );
      expect(tfGuard.lockedIds.has(txUnheldLowId.toLowerCase())).toBe(false);
      expect(tfGuard.lockedIds.has(txUnheldHigherId.toLowerCase())).toBe(true);
      expect(tfGuard.maxLockedId).toBe(txUnheldHigherId.toLowerCase());
    } finally {
      releaseHolder();
      await lockHolderPromise;
    }
  }, 60_000);

  it("[Block A2 C3] revalidates matched payload & revision under FOR UPDATE lock before source backfill and aborts with 409 BACKFILL_TARGET_MODIFIED on concurrent edit", async () => {
    const user = await signUpUser("BackfillRevalidateC3");
    const acc = await createAccount(user, {
      name: "BackfillGuard Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "200000",
    });

    // Helper to test concurrent edit to a specific column between unlocked candidate selection
    // and acquiring the FOR UPDATE lock inside reconcileDetailed.
    async function runConcurrentEditRace(
      label: string,
      editSql: string,
    ): Promise<void> {
      const txId = await withScope(
        user.ctx,
        async (tx) => {
          const scRes = await tx.client.query<{
            workspace_id: string;
            scope_id: string;
            owner_user_id: string;
            visibility: "private" | "shared";
          }>(
            `SELECT workspace_id, scope_id, owner_user_id, visibility
             FROM public.accounts
             WHERE id = $1::uuid`,
            [acc.id],
          );
          const s = scRes.rows[0]!;
          const ins = await tx.client.query<{ id: string }>(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               payee, title, source, source_id, status, posting_kind
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::text,
               $5::uuid, DATE '2026-03-08', -7500, 'PLN',
               $6::text, 'Race Item', 'manual', NULL, 'posted', 'ordinary'
             )
             RETURNING id`,
            [
              s.workspace_id,
              s.scope_id,
              s.owner_user_id,
              s.visibility,
              acc.id,
              `RacePayee-${label}`,
            ],
          );
          return ins.rows[0]!.id;
        },
        { pool: appPool },
      );

      let notifyEditorLocked!: () => void;
      const editorLocked = new Promise<void>((resolve) => {
        notifyEditorLocked = resolve;
      });
      let releaseEditorCommit!: () => void;
      const waitForRelease = new Promise<void>((resolve) => {
        releaseEditorCommit = resolve;
      });

      // Connection A: lock txId FOR UPDATE, mutate amount/date/payee, hold lock briefly until
      // Connection B has run its unlocked candidate read and blocked on SELECT ... FOR UPDATE.
      const editorPromise = withScope(
        user.ctx,
        async (tx) => {
          await tx.client.query(
            `SELECT id FROM public.transactions WHERE id = $1::uuid FOR UPDATE`,
            [txId],
          );
          await tx.client.query(editSql, [txId]);
          notifyEditorLocked();
          await waitForRelease;
        },
        { pool: appPool },
      );

      await editorLocked;

      // Connection B: start reconcileDetailed while Connection A's edit is UNCOMMITTED
      // (so unlocked windowRes reads the pre-edit values and selects txId for backfill,
      // then blocks on SELECT ... ORDER BY id ASC FOR UPDATE!).
      const reconcilePromise = withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(tx, acc.id, [
            {
              sourceId: `SRC-RACE-${label}`,
              booked: "2026-03-08",
              occurred: null,
              amount: { minor: -7500n, currency: "PLN" },
              payee: `RacePayee-${label}`,
              title: "Race Item",
            },
          ]),
        { pool: appPool },
      );

      // Give Connection B enough time to perform the unlocked read and queue on FOR UPDATE
      await new Promise((r) => setTimeout(r, 150));
      releaseEditorCommit();

      await editorPromise;

      await expect(reconcilePromise).rejects.toMatchObject({
        statusCode: 409,
        code: "BACKFILL_TARGET_MODIFIED",
      });

      // Verify source_id was NEVER attached to the modified transaction!
      const afterCheck = await withScope(
        user.ctx,
        async (tx) => {
          const r = await tx.client.query<{ source_id: string | null }>(
            "SELECT source_id FROM public.transactions WHERE id = $1::uuid",
            [txId],
          );
          return r.rows[0]!;
        },
        { pool: appPool },
      );
      expect(afterCheck.source_id).toBeNull();
    }

    await runConcurrentEditRace(
      "amount",
      `UPDATE public.transactions SET amount_minor = -9900, revision = revision + 1 WHERE id = $1::uuid`,
    );
    await runConcurrentEditRace(
      "bookedOn",
      `UPDATE public.transactions SET booked_on = DATE '2026-03-20', revision = revision + 1 WHERE id = $1::uuid`,
    );
    await runConcurrentEditRace(
      "payee",
      `UPDATE public.transactions SET payee = 'ChangedPayee', revision = revision + 1 WHERE id = $1::uuid`,
    );
  }, 60_000);
});
