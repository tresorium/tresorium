import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provision, resolveContext } from "../../apps/api/src/bootstrap.js";
import {
  AuthFailedError,
  createKeyring,
  createNonceGuard,
  deriveDomainKey,
  type Envelope,
  type KekKeyring,
  loadKeyringFromEnv,
  NonceReuseError,
  open,
  openAuthSecret,
  rewrap,
  rotateScopeDek,
  seal,
  sealAuthSecret,
  setDefaultVaultAdminDb,
  setDefaultVaultKeyring,
  type VaultAdminClient,
  type VaultAdminPoolLike,
  VaultError,
} from "../../apps/api/src/vault.js";
import { ForbiddenError, type Scope } from "../../packages/core/src/types.js";
import {
  createDrizzleDb,
  keyVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

async function loadScope(
  adminPool: TestPgPool,
  workspaceId: string,
  visibility: "shared" | "private",
  ownerUserId?: string,
): Promise<Scope> {
  const res = ownerUserId
    ? await adminPool.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: "shared" | "private";
      }>(
        "SELECT workspace_id, id, owner_user_id, visibility FROM public.scopes WHERE workspace_id = $1 AND visibility = $2 AND owner_user_id = $3",
        [workspaceId, visibility, ownerUserId],
      )
    : await adminPool.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: "shared" | "private";
      }>(
        "SELECT workspace_id, id, owner_user_id, visibility FROM public.scopes WHERE workspace_id = $1 AND visibility = $2",
        [workspaceId, visibility],
      );
  const row = res.rows[0];
  if (!row) {
    throw new Error(
      `Expected scope missing (workspace=${workspaceId}, visibility=${visibility})`,
    );
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

function flipFirstBit(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes);
  copy[0] = (copy[0] ?? 0) ^ 0x01;
  return copy;
}

describe("M1-04 · Koperty i rotacja bez przestoju (deny_wrong_key_scope)", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let appPool: TestPgPool;

  const kek1 = crypto.randomBytes(32);
  const kek2 = crypto.randomBytes(32);
  const kek3 = crypto.randomBytes(32);
  const authRootKey = crypto.randomBytes(32);

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    adminPool = db.createPool();

    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    bootstrapPool = db.createPool(bootstrapUrl);
    appPool = db.createPool(appUrl);
  }, 60_000);

  afterAll(async () => {
    setDefaultVaultKeyring(null);
    setDefaultVaultAdminDb(null);
    await db?.cleanup();
  }, 60_000);

  it("denies Owner A from opening or sealing Member B private scope with FORBIDDEN, and enforces viewer read-only boundaries", async () => {
    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: kek1 },
      authKey: authRootKey,
    });

    const ownerAId = crypto.randomUUID();
    const memberBId = crypto.randomUUID();
    const viewerCId = crypto.randomUUID();
    const ownerDId = crypto.randomUUID();

    const ownerAProv = await provision(ownerAId, { db: bootstrapPool });
    const ownerDProv = await provision(ownerDId, { db: bootstrapPool });

    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1, $2, 'member', 'active'),
              ($1, $3, 'viewer', 'active')`,
      [ownerAProv.workspace_id, memberBId, viewerCId],
    );
    await adminPool.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1, $2, 'private')`,
      [ownerAProv.workspace_id, memberBId],
    );

    const ownerACtx = await resolveContext(
      ownerAId,
      ownerAProv.workspace_id,
      bootstrapPool,
    );
    const memberBCtx = await resolveContext(
      memberBId,
      ownerAProv.workspace_id,
      bootstrapPool,
    );
    const viewerCCtx = await resolveContext(
      viewerCId,
      ownerAProv.workspace_id,
      bootstrapPool,
    );
    const ownerDCtx = await resolveContext(
      ownerDId,
      ownerDProv.workspace_id,
      bootstrapPool,
    );

    const aShared = await loadScope(
      adminPool,
      ownerAProv.workspace_id,
      "shared",
    );
    const ownerAPrivate = await loadScope(
      adminPool,
      ownerAProv.workspace_id,
      "private",
      ownerAId,
    );
    const memberBPrivate = await loadScope(
      adminPool,
      ownerAProv.workspace_id,
      "private",
      memberBId,
    );

    const recordId = crypto.randomUUID();
    const secretBytes = new TextEncoder().encode(
      "member-b-private-tax-payload:987654321",
    );

    // Member B seals in Member B's private scope
    const envelopeB = await withScope(
      memberBCtx,
      (tx) => seal(tx, memberBPrivate, recordId, secretBytes, { keyring }),
      { pool: appPool },
    );

    expect(envelopeB.version).toBe(1);
    expect(envelopeB.nonce.byteLength).toBe(12);
    expect(envelopeB.tag.byteLength).toBe(16);
    expect(envelopeB.ciphertext.byteLength).toBe(secretBytes.byteLength);

    // Member B reads back exact plaintext
    const readAsB = await withScope(
      memberBCtx,
      (tx) => open(tx, memberBPrivate, recordId, envelopeB, { keyring }),
      { pool: appPool },
    );
    expect(readAsB).toEqual(secretBytes);

    // Owner A attempting to open Member B's private scope -> FORBIDDEN
    const readAsA = withScope(
      ownerACtx,
      (tx) => open(tx, memberBPrivate, recordId, envelopeB, { keyring }),
      { pool: appPool },
    );
    await expect(readAsA).rejects.toThrow("FORBIDDEN");

    await expect(
      withScope(
        ownerACtx,
        (tx) => open(tx, memberBPrivate, recordId, envelopeB, { keyring }),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Owner A attempting to seal into Member B's private scope -> FORBIDDEN
    await expect(
      withScope(
        ownerACtx,
        (tx) =>
          seal(tx, memberBPrivate, crypto.randomUUID(), secretBytes, {
            keyring,
          }),
        { pool: appPool },
      ),
    ).rejects.toThrow("FORBIDDEN");

    // Cross-workspace Owner D attempting to open Workspace A shared scope -> FORBIDDEN
    const sharedRecordId = crypto.randomUUID();
    const sharedBytes = new TextEncoder().encode("household-shared-secret");
    const sharedEnvelope = await withScope(
      ownerACtx,
      (tx) => seal(tx, aShared, sharedRecordId, sharedBytes, { keyring }),
      { pool: appPool },
    );

    await expect(
      withScope(
        ownerDCtx,
        (tx) => open(tx, aShared, sharedRecordId, sharedEnvelope, { keyring }),
        { pool: appPool },
      ),
    ).rejects.toThrow("FORBIDDEN");

    // Viewer C CAN open shared scope envelope, CANNOT seal into shared scope, CANNOT open Member B private
    const readAsViewer = await withScope(
      viewerCCtx,
      (tx) => open(tx, aShared, sharedRecordId, sharedEnvelope, { keyring }),
      { pool: appPool },
    );
    expect(readAsViewer).toEqual(sharedBytes);

    await expect(
      withScope(
        viewerCCtx,
        (tx) => seal(tx, aShared, crypto.randomUUID(), sharedBytes, { keyring }),
        { pool: appPool },
      ),
    ).rejects.toThrow("FORBIDDEN");

    await expect(
      withScope(
        viewerCCtx,
        (tx) => open(tx, memberBPrivate, recordId, envelopeB, { keyring }),
        { pool: appPool },
      ),
    ).rejects.toThrow("FORBIDDEN");

    // Owner A attempting to open ownerAPrivate envelope by passing aShared (accessible but wrong scope) -> AUTH_FAILED
    const ownerPrivRecId = crypto.randomUUID();
    const ownerPrivEnv = await withScope(
      ownerACtx,
      (tx) =>
        seal(
          tx,
          ownerAPrivate,
          ownerPrivRecId,
          new TextEncoder().encode("owner-private-only"),
          { keyring },
        ),
      { pool: appPool },
    );
    await expect(
      withScope(
        ownerACtx,
        (tx) => open(tx, aShared, ownerPrivRecId, ownerPrivEnv, { keyring }),
        { pool: appPool },
      ),
    ).rejects.toThrow("AUTH_FAILED");

    // Verify Drizzle keyVersions schema matches live DB and no plaintext DEK/secret is stored
    const drizzleDb = createDrizzleDb(adminPool);
    const keyRows = await drizzleDb.select().from(keyVersions);
    const bKeyRow = keyRows.find((r) => r.id === envelopeB.keyId);
    expect(bKeyRow).toBeDefined();
    expect(bKeyRow?.wrappedDek.byteLength).toBe(32);
    expect(bKeyRow?.wrapNonce.byteLength).toBe(12);
    expect(bKeyRow?.wrapTag.byteLength).toBe(16);
    expect(bKeyRow?.dekVersion).toBe(1);
    expect(bKeyRow?.kekVersion).toBe(1);
    expect(bKeyRow?.status).toBe("active");
  });

  it("rejects tampering with id, tag, version, keyId, nonce, ciphertext, or DB wrapped_dek with AUTH_FAILED", async () => {
    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: kek1 },
    });

    const userId = crypto.randomUUID();
    const ctx = await provision(userId, { db: bootstrapPool });
    const privScope = await loadScope(
      adminPool,
      ctx.workspace_id,
      "private",
      userId,
    );

    const recordId = crypto.randomUUID();
    const plaintext = new TextEncoder().encode("tamper-resistance-payload");
    const envelope = await withScope(
      ctx,
      (tx) => seal(tx, privScope, recordId, plaintext, { keyring }),
      { pool: appPool },
    );

    // 1. Tampered record id
    await expect(
      withScope(
        ctx,
        (tx) =>
          open(tx, privScope, crypto.randomUUID(), envelope, { keyring }),
        { pool: appPool },
      ),
    ).rejects.toThrow("AUTH_FAILED");

    // 2. Tampered tag
    await expect(
      withScope(
        ctx,
        (tx) =>
          open(
            tx,
            privScope,
            recordId,
            { ...envelope, tag: flipFirstBit(envelope.tag) },
            { keyring },
          ),
        { pool: appPool },
      ),
    ).rejects.toThrow("AUTH_FAILED");

    // 3. Tampered version (next version & invalid version 0)
    await expect(
      withScope(
        ctx,
        (tx) =>
          open(
            tx,
            privScope,
            recordId,
            { ...envelope, version: envelope.version + 1 },
            { keyring },
          ),
        { pool: appPool },
      ),
    ).rejects.toThrow("AUTH_FAILED");

    await expect(
      withScope(
        ctx,
        (tx) =>
          open(tx, privScope, recordId, { ...envelope, version: 0 }, { keyring }),
        { pool: appPool },
      ),
    ).rejects.toThrow("AUTH_FAILED");

    // 4. Tampered keyId
    await expect(
      withScope(
        ctx,
        (tx) =>
          open(
            tx,
            privScope,
            recordId,
            { ...envelope, keyId: crypto.randomUUID() },
            { keyring },
          ),
        { pool: appPool },
      ),
    ).rejects.toThrow("AUTH_FAILED");

    // 5. Tampered nonce
    await expect(
      withScope(
        ctx,
        (tx) =>
          open(
            tx,
            privScope,
            recordId,
            { ...envelope, nonce: flipFirstBit(envelope.nonce) },
            { keyring },
          ),
        { pool: appPool },
      ),
    ).rejects.toThrow("AUTH_FAILED");

    // 6. Tampered ciphertext
    await expect(
      withScope(
        ctx,
        (tx) =>
          open(
            tx,
            privScope,
            recordId,
            { ...envelope, ciphertext: flipFirstBit(envelope.ciphertext) },
            { keyring },
          ),
        { pool: appPool },
      ),
    ).rejects.toThrow("AUTH_FAILED");

    // 7. Malformed tag length -> AuthFailedError
    await expect(
      withScope(
        ctx,
        (tx) =>
          open(
            tx,
            privScope,
            recordId,
            { ...envelope, tag: envelope.tag.subarray(0, 8) },
            { keyring },
          ),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(AuthFailedError);

    // 8. Tampered wrapped_dek in PostgreSQL -> AUTH_FAILED
    const originalWrap = await adminPool.query<{ wrapped_dek: Buffer }>(
      "SELECT wrapped_dek FROM public.key_versions WHERE id = $1::uuid",
      [envelope.keyId],
    );
    const corruptedWrap = Buffer.from(flipFirstBit(originalWrap.rows[0]!.wrapped_dek));
    await adminPool.query(
      "UPDATE public.key_versions SET wrapped_dek = $1::bytea WHERE id = $2::uuid",
      [corruptedWrap, envelope.keyId],
    );
    try {
      await expect(
        withScope(
          ctx,
          (tx) => open(tx, privScope, recordId, envelope, { keyring }),
          { pool: appPool },
        ),
      ).rejects.toThrow("AUTH_FAILED");
    } finally {
      await adminPool.query(
        "UPDATE public.key_versions SET wrapped_dek = $1::bytea WHERE id = $2::uuid",
        [originalWrap.rows[0]!.wrapped_dek, envelope.keyId],
      );
    }
  });

  it("rewraps DEKs to KEK v2 without downtime, preserves plaintext equality, returns 0 on repeat, and supports 1-arg rewrap(2)", async () => {
    const freshDbUrl = await db.createFreshDatabase();
    await migrate({ connectionString: freshDbUrl });
    const freshAdmin = db.createPool(freshDbUrl);
    const freshBootstrapUrl = await db.createRestrictedLoginUrl(
      ["tresorium_bootstrap"],
      freshDbUrl,
    );
    const freshAppUrl = await db.createRestrictedLoginUrl(
      ["tresorium_app"],
      freshDbUrl,
    );
    const freshBootstrap = db.createPool(freshBootstrapUrl);
    const freshApp = db.createPool(freshAppUrl);

    const keyringV1 = createKeyring({
      activeVersion: 1,
      keys: { 1: kek1 },
    });

    const user1 = crypto.randomUUID();
    const user2 = crypto.randomUUID();
    const ctx1 = await provision(user1, { db: freshBootstrap });
    const ctx2 = await provision(user2, { db: freshBootstrap });

    const scope1Shared = await loadScope(freshAdmin, ctx1.workspace_id, "shared");
    const scope1Priv = await loadScope(
      freshAdmin,
      ctx1.workspace_id,
      "private",
      user1,
    );
    const scope2Priv = await loadScope(
      freshAdmin,
      ctx2.workspace_id,
      "private",
      user2,
    );

    const rec1 = crypto.randomUUID();
    const rec2 = crypto.randomUUID();
    const rec3 = crypto.randomUUID();
    const before1 = new TextEncoder().encode("plaintext-before-rewrap-shared");
    const before2 = new TextEncoder().encode("plaintext-before-rewrap-priv-1");
    const before3 = new TextEncoder().encode("plaintext-before-rewrap-priv-2");

    const env1 = await withScope(
      ctx1,
      (tx) => seal(tx, scope1Shared, rec1, before1, { keyring: keyringV1 }),
      { pool: freshApp },
    );
    const env2 = await withScope(
      ctx1,
      (tx) => seal(tx, scope1Priv, rec2, before2, { keyring: keyringV1 }),
      { pool: freshApp },
    );
    const env3 = await withScope(
      ctx2,
      (tx) => seal(tx, scope2Priv, rec3, before3, { keyring: keyringV1 }),
      { pool: freshApp },
    );

    const preNonces = await freshAdmin.query<{
      id: string;
      wrap_nonce: Buffer;
      kek_version: number;
    }>("SELECT id, wrap_nonce, kek_version FROM public.key_versions ORDER BY id");
    expect(preNonces.rows).toHaveLength(3);
    expect(preNonces.rows.every((r) => r.kek_version === 1)).toBe(true);

    // Configure env/default keyring with v1 + v2 and test exact 1-arg rewrap(2)
    const prevMigUrl = process.env.MIGRATION_DATABASE_URL;
    const prevKekJson = process.env.TRESORIUM_KEK_JSON;
    try {
      process.env.MIGRATION_DATABASE_URL = freshDbUrl;
      process.env.TRESORIUM_KEK_JSON = JSON.stringify({
        activeVersion: 2,
        keys: {
          "1": kek1.toString("base64"),
          "2": kek2.toString("base64"),
        },
      });
      setDefaultVaultKeyring(null);
      setDefaultVaultAdminDb(null);

      const rewrappedCount = await rewrap(2);
      expect(rewrappedCount).toBe(3);

      // Repeat rewrap(2) returns 0
      const repeatCount = await rewrap(2);
      expect(repeatCount).toBe(0);

      // Verify DB rows updated to kek_version = 2 with fresh wrap nonces and incremented revision
      const postRows = await freshAdmin.query<{
        id: string;
        wrap_nonce: Buffer;
        kek_version: number;
        revision: string;
        rotated_at: Date | null;
      }>(
        "SELECT id, wrap_nonce, kek_version, revision, rotated_at FROM public.key_versions ORDER BY id",
      );
      expect(postRows.rows).toHaveLength(3);
      for (let i = 0; i < postRows.rows.length; i++) {
        expect(postRows.rows[i]!.kek_version).toBe(2);
        expect(Number(postRows.rows[i]!.revision)).toBe(2);
        expect(postRows.rows[i]!.rotated_at).not.toBeNull();
        expect(postRows.rows[i]!.wrap_nonce.equals(preNonces.rows[i]!.wrap_nonce)).toBe(
          false,
        );
      }

      // Now open using keyring containing ONLY KEK v2 (proving DEKs are genuinely wrapped with KEK v2!)
      const keyringV2Only = createKeyring({
        activeVersion: 2,
        keys: { 2: kek2 },
      });

      const after1 = await withScope(
        ctx1,
        (tx) => open(tx, scope1Shared, rec1, env1, { keyring: keyringV2Only }),
        { pool: freshApp },
      );
      const after2 = await withScope(
        ctx1,
        (tx) => open(tx, scope1Priv, rec2, env2, { keyring: keyringV2Only }),
        { pool: freshApp },
      );
      const after3 = await withScope(
        ctx2,
        (tx) => open(tx, scope2Priv, rec3, env3, { keyring: keyringV2Only }),
        { pool: freshApp },
      );

      expect(after1).toEqual(before1);
      expect(after2).toEqual(before2);
      expect(after3).toEqual(before3);
    } finally {
      if (prevMigUrl === undefined) delete process.env.MIGRATION_DATABASE_URL;
      else process.env.MIGRATION_DATABASE_URL = prevMigUrl;
      if (prevKekJson === undefined) delete process.env.TRESORIUM_KEK_JSON;
      else process.env.TRESORIUM_KEK_JSON = prevKekJson;
    }
  });

  it("resumes cleanly after mid-batch failure and handles concurrent seal() writes during rotation", async () => {
    const freshDbUrl = await db.createFreshDatabase();
    await migrate({ connectionString: freshDbUrl });
    const freshAdmin = db.createPool(freshDbUrl);
    const freshBootstrapUrl = await db.createRestrictedLoginUrl(
      ["tresorium_bootstrap"],
      freshDbUrl,
    );
    const freshAppUrl = await db.createRestrictedLoginUrl(
      ["tresorium_app"],
      freshDbUrl,
    );
    const freshBootstrap = db.createPool(freshBootstrapUrl);
    const freshApp = db.createPool(freshAppUrl);

    const keyringV1 = createKeyring({
      activeVersion: 1,
      keys: { 1: kek1 },
    });
    // Phase-2 zero-downtime rolling worker: knows both KEK v1 & v2, still writes with v1
    const keyringRollingOldWriter: KekKeyring = createKeyring({
      activeVersion: 1,
      keys: { 1: kek1, 2: kek2 },
    });
    const keyringV1V2: KekKeyring = createKeyring({
      activeVersion: 2,
      keys: { 1: kek1, 2: kek2 },
    });

    // Provision 3 users -> 4 scopes with DEKs at KEK v1 (plus 1 fresh scope for concurrent seal)
    const users = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ] as const;
    const ctxs = await Promise.all(
      users.map((u) => provision(u, { db: freshBootstrap })),
    );

    const scopesToSeed: Array<{
      ctx: (typeof ctxs)[number];
      scope: Scope;
      recId: string;
      plaintext: Uint8Array;
      envelope?: Envelope;
    }> = [
      {
        ctx: ctxs[0]!,
        scope: await loadScope(freshAdmin, ctxs[0]!.workspace_id, "shared"),
        recId: crypto.randomUUID(),
        plaintext: new TextEncoder().encode("batch-scope-1"),
      },
      {
        ctx: ctxs[0]!,
        scope: await loadScope(
          freshAdmin,
          ctxs[0]!.workspace_id,
          "private",
          users[0],
        ),
        recId: crypto.randomUUID(),
        plaintext: new TextEncoder().encode("batch-scope-2"),
      },
      {
        ctx: ctxs[1]!,
        scope: await loadScope(freshAdmin, ctxs[1]!.workspace_id, "shared"),
        recId: crypto.randomUUID(),
        plaintext: new TextEncoder().encode("batch-scope-3"),
      },
      {
        ctx: ctxs[1]!,
        scope: await loadScope(
          freshAdmin,
          ctxs[1]!.workspace_id,
          "private",
          users[1],
        ),
        recId: crypto.randomUUID(),
        plaintext: new TextEncoder().encode("batch-scope-4"),
      },
    ];

    const concurrentFreshScope = await loadScope(
      freshAdmin,
      ctxs[2]!.workspace_id,
      "private",
      users[2],
    );
    const concurrentStragglerScope = await loadScope(
      freshAdmin,
      ctxs[2]!.workspace_id,
      "shared",
    );

    for (const item of scopesToSeed) {
      item.envelope = await withScope(
        item.ctx,
        (tx) =>
          seal(tx, item.scope, item.recId, item.plaintext, {
            keyring: keyringV1,
          }),
        { pool: freshApp },
      );
    }

    // 1. Mid-batch failure after batch 1 (batchSize: 1)
    await expect(
      rewrap(2, {
        db: freshAdmin,
        keyring: keyringV1V2,
        batchSize: 1,
        onBatch: ({ batchNumber }) => {
          if (batchNumber === 1) {
            throw new Error("simulated crash after batch 1");
          }
        },
      }),
    ).rejects.toThrow(/simulated crash after batch 1/);

    // Verify 1 row is durably at KEK v2 and 3 rows remain at KEK v1
    const midCounts = await freshAdmin.query<{
      kek_version: number;
      cnt: string;
    }>(
      "SELECT kek_version, COUNT(*)::text AS cnt FROM public.key_versions GROUP BY kek_version ORDER BY kek_version",
    );
    expect(
      midCounts.rows.map((r) => ({
        kek_version: r.kek_version,
        cnt: Number(r.cnt),
      })),
    ).toEqual([
      { kek_version: 1, cnt: 3 },
      { kek_version: 2, cnt: 1 },
    ]);

    // Zero downtime: ALL 4 records (both already-rotated v2 and pending v1) decrypt cleanly mid-rotation!
    for (const item of scopesToSeed) {
      const opened = await withScope(
        item.ctx,
        (tx) =>
          open(tx, item.scope, item.recId, item.envelope!, {
            keyring: keyringV1V2,
          }),
        { pool: freshApp },
      );
      expect(opened).toEqual(item.plaintext);
    }

    // 2. Resume rewrap(2) WHILE concurrently performing seal() on existing scopes AND lazily provisioning a brand-new scope!
    const concurrentResults: Array<{
      ctx: (typeof ctxs)[number];
      scope: Scope;
      recId: string;
      plaintext: Uint8Array;
      envelope: Envelope;
    }> = [];

    const resumedCount = await rewrap(2, {
      db: freshAdmin,
      keyring: keyringV1V2,
      batchSize: 1,
      onBatch: async ({ batchNumber }) => {
        if (batchNumber === 1) {
          // Concurrent writes during active rotation (existing scope, parallel cold-path race, and a lagging v1 writer creating a brand-new DEK mid-rotation)
          const [envExisting, envFreshRolling, envFreshParallel, envStragglerV1] =
            await Promise.all([
              withScope(
                ctxs[0]!,
                (tx) =>
                  seal(
                    tx,
                    scopesToSeed[0]!.scope,
                    "concurrent-existing-1",
                    new TextEncoder().encode("during-rotation-existing"),
                    { keyring: keyringV1V2 },
                  ),
                { pool: freshApp },
              ),
              withScope(
                ctxs[2]!,
                (tx) =>
                  seal(
                    tx,
                    concurrentFreshScope,
                    "concurrent-fresh-1",
                    new TextEncoder().encode("during-rotation-fresh-1"),
                    { keyring: keyringRollingOldWriter },
                  ),
                { pool: freshApp },
              ),
              withScope(
                ctxs[2]!,
                (tx) =>
                  seal(
                    tx,
                    concurrentFreshScope,
                    "concurrent-fresh-2",
                    new TextEncoder().encode("during-rotation-fresh-2"),
                    { keyring: keyringV1V2 },
                  ),
                { pool: freshApp },
              ),
              withScope(
                ctxs[2]!,
                (tx) =>
                  seal(
                    tx,
                    concurrentStragglerScope,
                    "concurrent-straggler-v1",
                    new TextEncoder().encode("during-rotation-straggler-v1"),
                    { keyring: keyringRollingOldWriter },
                  ),
                { pool: freshApp },
              ),
            ]);

          concurrentResults.push(
            {
              ctx: ctxs[0]!,
              scope: scopesToSeed[0]!.scope,
              recId: "concurrent-existing-1",
              plaintext: new TextEncoder().encode("during-rotation-existing"),
              envelope: envExisting,
            },
            {
              ctx: ctxs[2]!,
              scope: concurrentFreshScope,
              recId: "concurrent-fresh-1",
              plaintext: new TextEncoder().encode("during-rotation-fresh-1"),
              envelope: envFreshRolling,
            },
            {
              ctx: ctxs[2]!,
              scope: concurrentFreshScope,
              recId: "concurrent-fresh-2",
              plaintext: new TextEncoder().encode("during-rotation-fresh-2"),
              envelope: envFreshParallel,
            },
            {
              ctx: ctxs[2]!,
              scope: concurrentStragglerScope,
              recId: "concurrent-straggler-v1",
              plaintext: new TextEncoder().encode("during-rotation-straggler-v1"),
              envelope: envStragglerV1,
            },
          );
        }
      },
    });

    // At least the 3 remaining seeded rows + the mid-rotation straggler v1 row (and +1 if envFreshRolling won the race) were rewrapped
    expect(resumedCount).toBeGreaterThanOrEqual(4);

    // Repeating rewrap(2) returns 0 and ALL key_versions rows are now at kek_version = 2
    expect(
      await rewrap(2, { db: freshAdmin, keyring: keyringV1V2, batchSize: 1 }),
    ).toBe(0);

    const remainingOld = await freshAdmin.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.key_versions WHERE kek_version <> 2",
    );
    expect(Number(remainingOld.rows[0]?.cnt)).toBe(0);

    // Verify every pre-existing AND concurrent envelope opens cleanly with KEK v2 only
    const keyringV2Only = createKeyring({ activeVersion: 2, keys: { 2: kek2 } });
    for (const item of [...scopesToSeed, ...concurrentResults]) {
      const decrypted = await withScope(
        item.ctx,
        (tx) =>
          open(tx, item.scope, item.recId, item.envelope!, {
            keyring: keyringV2Only,
          }),
        { pool: freshApp },
      );
      expect(decrypted).toEqual(item.plaintext);
    }
  });

  it("opens old backup envelopes across retired DEK versions and historical KEK versions", async () => {
    const keyringV1 = createKeyring({ activeVersion: 1, keys: { 1: kek1 } });
    const keyringV1V2V3 = createKeyring({
      activeVersion: 3,
      keys: { 1: kek1, 2: kek2, 3: kek3 },
    });

    const userId = crypto.randomUUID();
    const ctx = await provision(userId, { db: bootstrapPool });
    const privScope = await loadScope(
      adminPool,
      ctx.workspace_id,
      "private",
      userId,
    );

    // Backup snapshot taken at DEK v1 + KEK v1
    const backupRecId = crypto.randomUUID();
    const backupPlaintext = new TextEncoder().encode(
      "old-backup-ledger-entry-2025",
    );
    const backupEnvelope = await withScope(
      ctx,
      (tx) =>
        seal(tx, privScope, backupRecId, backupPlaintext, {
          keyring: keyringV1,
        }),
      { pool: appPool },
    );
    expect(backupEnvelope.version).toBe(1);

    // Snapshot raw DEK v1 row (still wrapped at kek_version = 1) as it would exist in a cold backup
    const dekV1BackupRow = await adminPool.query<{
      id: string;
      wrapped_dek: Buffer;
      wrap_nonce: Buffer;
      wrap_tag: Buffer;
      kek_version: number;
    }>(
      "SELECT id, wrapped_dek, wrap_nonce, wrap_tag, kek_version FROM public.key_versions WHERE id = $1::uuid",
      [backupEnvelope.keyId],
    );
    expect(dekV1BackupRow.rows[0]?.kek_version).toBe(1);

    // Rotate scope DEK to v2 under KEK v3 (active writes now use DEK v2 / KEK v3)
    const rotated = await withScope(
      ctx,
      (tx) => rotateScopeDek(tx, privScope, { keyring: keyringV1V2V3 }),
      { pool: appPool },
    );
    expect(rotated.dekVersion).toBe(2);
    expect(rotated.kekVersion).toBe(3);

    const newRecId = crypto.randomUUID();
    const newPlaintext = new TextEncoder().encode("post-rotation-entry-2026");
    const newEnvelope = await withScope(
      ctx,
      (tx) =>
        seal(tx, privScope, newRecId, newPlaintext, {
          keyring: keyringV1V2V3,
        }),
      { pool: appPool },
    );
    expect(newEnvelope.version).toBe(2);
    expect(newEnvelope.keyId).toBe(rotated.keyId);

    // Both old backup envelope (retired DEK v1 still wrapped under historical KEK v1) and new envelope (active DEK v2 under KEK v3) decrypt cleanly!
    const restoredOld = await withScope(
      ctx,
      (tx) =>
        open(tx, privScope, backupRecId, backupEnvelope, {
          keyring: keyringV1V2V3,
        }),
      { pool: appPool },
    );
    const openedNew = await withScope(
      ctx,
      (tx) =>
        open(tx, privScope, newRecId, newEnvelope, {
          keyring: keyringV1V2V3,
        }),
      { pool: appPool },
    );

    expect(restoredOld).toEqual(backupPlaintext);
    expect(openedNew).toEqual(newPlaintext);
  });

  it("blocks nonce reuse for both record sealing and DEK wrapping", async () => {
    const keyring = createKeyring({ activeVersion: 1, keys: { 1: kek1 } });
    const userId = crypto.randomUUID();
    const ctx = await provision(userId, { db: bootstrapPool });
    const privScope = await loadScope(
      adminPool,
      ctx.workspace_id,
      "private",
      userId,
    );

    // First lazily create the scope DEK with a real random nonce
    const initEnv = await withScope(
      ctx,
      (tx) =>
        seal(tx, privScope, "init", new TextEncoder().encode("init"), {
          keyring,
        }),
      { pool: appPool },
    );
    expect(initEnv.keyId).toBeTruthy();

    // Now inject a fixed nonce generator + shared nonceGuard -> 1st write succeeds, 2nd write with repeated nonce MUST be blocked!
    const guard = createNonceGuard();
    const repeatedNonce = new Uint8Array(crypto.randomBytes(12));
    const fixedNonceGen = () => new Uint8Array(repeatedNonce);

    const firstEnv = await withScope(
      ctx,
      (tx) =>
        seal(tx, privScope, "rec-1", new TextEncoder().encode("first"), {
          keyring,
          nonceGuard: guard,
          generateNonce: fixedNonceGen,
        }),
      { pool: appPool },
    );
    expect(firstEnv.nonce).toEqual(repeatedNonce);

    await expect(
      withScope(
        ctx,
        (tx) =>
          seal(tx, privScope, "rec-2", new TextEncoder().encode("second"), {
            keyring,
            nonceGuard: guard,
            generateNonce: fixedNonceGen,
          }),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(NonceReuseError);

    // DB-level constraint also rejects duplicate (kek_version, wrap_nonce) even across fresh processes!
    const existingRow = await adminPool.query<{
      kek_version: number;
      wrap_nonce: Buffer;
    }>(
      "SELECT kek_version, wrap_nonce FROM public.key_versions WHERE id = $1::uuid",
      [initEnv.keyId],
    );
    await expect(
      adminPool.query(
        `INSERT INTO public.key_versions (
           workspace_id, scope_id, owner_user_id, visibility,
           dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, status
         ) VALUES ($1, $2, $3, $4, 99, $5, $6, $7, $8, 'retired')`,
        [
          privScope.workspace_id,
          privScope.scope_id,
          privScope.owner_user_id,
          privScope.visibility,
          existingRow.rows[0]!.kek_version,
          crypto.randomBytes(32),
          existingRow.rows[0]!.wrap_nonce,
          crypto.randomBytes(16),
        ],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    // Runtime role cannot DELETE historical key_versions (42501), cannot mutate wrapped key material or version columns (42501),
    // admin cannot mutate immutable identity columns (22023), and retired DEKs cannot transition back to active (22023)
    await expect(
      withScope(
        ctx,
        async (tx) => {
          await tx.client.query(
            "DELETE FROM public.key_versions WHERE id = $1::uuid",
            [initEnv.keyId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.key_versions SET wrapped_dek = $1::bytea WHERE id = $2::uuid",
            [crypto.randomBytes(32), initEnv.keyId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.key_versions SET kek_version = 2 WHERE id = $1::uuid",
            [initEnv.keyId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.key_versions SET dek_version = 99 WHERE id = $1::uuid",
            [initEnv.keyId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      adminPool.query(
        "UPDATE public.key_versions SET dek_version = 99 WHERE id = $1::uuid",
        [initEnv.keyId],
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // Retire initEnv's DEK via rotateScopeDek, then verify 'retired' -> 'active' is forbidden (22023)
    await withScope(
      ctx,
      (tx) => rotateScopeDek(tx, privScope, { keyring }),
      { pool: appPool },
    );
    await expect(
      withScope(
        ctx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.key_versions SET status = 'active' WHERE id = $1::uuid",
            [initEnv.keyId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "22023" });
  });

  it("strictly isolates auth_bootstrap key domain from user scope DEKs and other domains", async () => {
    const keyringWithAuth = createKeyring({
      activeVersion: 1,
      keys: { 1: kek1 },
      authKey: authRootKey,
    });
    const keyringDerivedAuth = createKeyring({
      activeVersion: 1,
      keys: { 1: kek1 },
    });

    // Verify HKDF domain separation produces distinct 256-bit keys across every domain
    const kDekWrap = deriveDomainKey(kek1, "dek_wrap", 1);
    const kAuth = deriveDomainKey(kek1, "auth_bootstrap", 1);
    const kSigning = deriveDomainKey(kek1, "signing", 1);
    const kBackup = deriveDomainKey(kek1, "backup", 1);
    const uniqueHex = new Set([
      kDekWrap.toString("hex"),
      kAuth.toString("hex"),
      kSigning.toString("hex"),
      kBackup.toString("hex"),
    ]);
    expect(uniqueHex.size).toBe(4);

    const userId = crypto.randomUUID();
    const ctx = await provision(userId, { db: bootstrapPool });
    const privScope = await loadScope(
      adminPool,
      ctx.workspace_id,
      "private",
      userId,
    );

    const totpSeed = new TextEncoder().encode("JBSWY3DPEHPK3PXP");
    const authEnv = sealAuthSecret("totp_seed", userId, totpSeed, {
      keyring: keyringWithAuth,
    });

    // Opens cleanly with matching purpose, secretId, and auth key domain
    expect(
      openAuthSecret("totp_seed", userId, authEnv, {
        keyring: keyringWithAuth,
      }),
    ).toEqual(totpSeed);

    // Wrong purpose or wrong secretId -> AUTH_FAILED
    expect(() =>
      openAuthSecret("oauth_refresh_token", userId, authEnv, {
        keyring: keyringWithAuth,
      }),
    ).toThrow("AUTH_FAILED");
    expect(() =>
      openAuthSecret("totp_seed", crypto.randomUUID(), authEnv, {
        keyring: keyringWithAuth,
      }),
    ).toThrow("AUTH_FAILED");

    // User scope open() CANNOT open an auth_bootstrap Envelope -> AUTH_FAILED
    await expect(
      withScope(
        ctx,
        (tx) =>
          open(tx, privScope, userId, authEnv, { keyring: keyringWithAuth }),
        { pool: appPool },
      ),
    ).rejects.toThrow("AUTH_FAILED");

    // auth_bootstrap openAuthSecret() CANNOT open a user scope Envelope -> AUTH_FAILED
    const userRecId = crypto.randomUUID();
    const userEnv = await withScope(
      ctx,
      (tx) =>
        seal(
          tx,
          privScope,
          userRecId,
          new TextEncoder().encode("user-financial-note"),
          { keyring: keyringDerivedAuth },
        ),
      { pool: appPool },
    );

    expect(() =>
      openAuthSecret("record_payload", userRecId, userEnv, {
        keyring: keyringDerivedAuth,
      }),
    ).toThrow("AUTH_FAILED");

    // Verify TRESORIUM_KEK_FILE secret file loading works cleanly
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-kek-"));
    const kekFile = path.join(tmpDir, "kek.json");
    const authKeyFile = path.join(tmpDir, "auth.key");
    const prevKekJson = process.env.TRESORIUM_KEK_JSON;
    const prevKekFile = process.env.TRESORIUM_KEK_FILE;
    const prevAuthKey = process.env.TRESORIUM_AUTH_KEY;
    const prevAuthFile = process.env.TRESORIUM_AUTH_KEY_FILE;
    try {
      await fs.writeFile(
        kekFile,
        JSON.stringify({
          activeVersion: 1,
          keys: { "1": kek1.toString("hex") },
        }),
        "utf8",
      );
      await fs.writeFile(authKeyFile, authRootKey.toString("base64"), "utf8");

      delete process.env.TRESORIUM_KEK_JSON;
      delete process.env.TRESORIUM_AUTH_KEY;
      process.env.TRESORIUM_KEK_FILE = kekFile;
      process.env.TRESORIUM_AUTH_KEY_FILE = authKeyFile;
      setDefaultVaultKeyring(null);

      const envFromFiles = sealAuthSecret("totp_seed", userId, totpSeed);
      expect(openAuthSecret("totp_seed", userId, envFromFiles)).toEqual(
        totpSeed,
      );

      // Standalone auth bootstrap service works with ONLY TRESORIUM_AUTH_KEY_FILE (zero KEK access!)
      delete process.env.TRESORIUM_KEK_FILE;
      const standaloneAuthEnv = sealAuthSecret(
        "totp_seed",
        userId,
        new Uint8Array(0),
      );
      expect(
        openAuthSecret("totp_seed", userId, standaloneAuthEnv),
      ).toEqual(new Uint8Array(0));
    } finally {
      if (prevKekJson === undefined) delete process.env.TRESORIUM_KEK_JSON;
      else process.env.TRESORIUM_KEK_JSON = prevKekJson;
      if (prevKekFile === undefined) delete process.env.TRESORIUM_KEK_FILE;
      else process.env.TRESORIUM_KEK_FILE = prevKekFile;
      if (prevAuthKey === undefined) delete process.env.TRESORIUM_AUTH_KEY;
      else process.env.TRESORIUM_AUTH_KEY = prevAuthKey;
      if (prevAuthFile === undefined) delete process.env.TRESORIUM_AUTH_KEY_FILE;
      else process.env.TRESORIUM_AUTH_KEY_FILE = prevAuthFile;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("refuses rewrap() under RLS-restricted roles (RLS_BYPASS_REQUIRED) and refuses monotonic KEK downgrades", async () => {
    const freshDbUrl = await db.createFreshDatabase();
    await migrate({ connectionString: freshDbUrl });
    const freshAdmin = db.createPool(freshDbUrl);
    const freshBootstrapUrl = await db.createRestrictedLoginUrl(
      ["tresorium_bootstrap"],
      freshDbUrl,
    );
    const freshAppUrl = await db.createRestrictedLoginUrl(
      ["tresorium_app"],
      freshDbUrl,
    );
    const freshBootstrap = db.createPool(freshBootstrapUrl);
    const freshApp = db.createPool(freshAppUrl);

    const keyringV1V2 = createKeyring({
      activeVersion: 2,
      keys: { 1: kek1, 2: kek2 },
    });

    const userId = crypto.randomUUID();
    const ctx = await provision(userId, { db: freshBootstrap });
    const privScope = await loadScope(
      freshAdmin,
      ctx.workspace_id,
      "private",
      userId,
    );

    // Seed a DEK wrapped at KEK v2
    await withScope(
      ctx,
      (tx) =>
        seal(tx, privScope, "v2-record", new TextEncoder().encode("v2-data"), {
          keyring: keyringV1V2,
        }),
      { pool: freshApp },
    );

    // 1. Restricted tresorium_app role MUST fail closed with RLS_BYPASS_REQUIRED (never silently return 0!)
    let restrictedError: unknown;
    try {
      await rewrap(2, { db: freshApp, keyring: keyringV1V2 });
    } catch (err) {
      restrictedError = err;
    }
    expect(restrictedError).toBeInstanceOf(VaultError);
    expect(restrictedError).toMatchObject({ code: "RLS_BYPASS_REQUIRED" });

    // 2. Monotonic forward-only check: rewrap(1) on v2 rows MUST return 0 and NEVER downgrade them
    const beforeSnapshot = await freshAdmin.query<{
      id: string;
      kek_version: number;
      revision: string;
      wrap_nonce: Buffer;
    }>(
      "SELECT id, kek_version, revision, wrap_nonce FROM public.key_versions ORDER BY id",
    );
    expect(beforeSnapshot.rows).toHaveLength(1);
    expect(beforeSnapshot.rows[0]!.kek_version).toBe(2);

    const downgradeCount = await rewrap(1, {
      db: freshAdmin,
      keyring: keyringV1V2,
    });
    expect(downgradeCount).toBe(0);

    const afterSnapshot = await freshAdmin.query<{
      id: string;
      kek_version: number;
      revision: string;
      wrap_nonce: Buffer;
    }>(
      "SELECT id, kek_version, revision, wrap_nonce FROM public.key_versions ORDER BY id",
    );
    expect(afterSnapshot.rows).toEqual(beforeSnapshot.rows);
  });

  it("evicts poisoned pooled clients on failed BEGIN or failed ROLLBACK (including wrap-nonce conflict), preserves healthy clients, and detects COMMIT->ROLLBACK", async () => {
    const keyringV1V2 = createKeyring({
      activeVersion: 2,
      keys: { 1: kek1, 2: kek2 },
    });

    // Build one valid wrapped DEK row at KEK v1 using real crypto so prepareRewrapRow succeeds cleanly
    const sampleUserId = crypto.randomUUID();
    const sampleCtx = await provision(sampleUserId, { db: bootstrapPool });
    const sampleScope = await loadScope(
      adminPool,
      sampleCtx.workspace_id,
      "private",
      sampleUserId,
    );
    const sampleEnv = await withScope(
      sampleCtx,
      (tx) =>
        seal(
          tx,
          sampleScope,
          "pool-probe",
          new TextEncoder().encode("probe"),
          { keyring: createKeyring({ activeVersion: 1, keys: { 1: kek1 } }) },
        ),
      { pool: appPool },
    );
    const sampleRowRes = await adminPool.query(
      "SELECT id, workspace_id, scope_id, owner_user_id, visibility, dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, revision FROM public.key_versions WHERE id = $1::uuid",
      [sampleEnv.keyId],
    );
    const sampleRow = sampleRowRes.rows[0]!;

    const makeMockAdminPool = (mode: {
      failBegin?: boolean;
      failUpdate?: "generic" | "wrap_nonce";
      failRollback?: boolean;
      commitReturnsRollback?: boolean;
    }) => {
      const releaseArgs: Array<Error | boolean | undefined> = [];
      let batchFetched = false;
      const mockPool: VaultAdminPoolLike = {
        async connect(): Promise<VaultAdminClient> {
          return {
            query: (async (queryText: string | { text?: string }) => {
              const sqlText =
                typeof queryText === "string"
                  ? queryText
                  : (queryText.text ?? "");
              if (sqlText.includes("pg_catalog.pg_roles")) {
                return { rows: [{ can_bypass_rls: true }] };
              }
              if (sqlText.includes("FROM public.key_versions")) {
                if (!batchFetched) {
                  batchFetched = true;
                  return { rows: [sampleRow] };
                }
                return { rows: [] };
              }
              if (sqlText === "BEGIN") {
                if (mode.failBegin) {
                  throw new Error("simulated BEGIN failure");
                }
                return { rows: [], command: "BEGIN" };
              }
              if (sqlText.startsWith("UPDATE public.key_versions")) {
                if (mode.failUpdate === "wrap_nonce") {
                  throw Object.assign(new Error("duplicate wrap_nonce"), {
                    code: "23505",
                    constraint: "key_versions_kek_version_wrap_nonce_unique",
                  });
                }
                if (mode.failUpdate === "generic") {
                  throw new Error("simulated UPDATE failure");
                }
                return { rows: [], rowCount: 1, command: "UPDATE" };
              }
              if (sqlText === "COMMIT") {
                return {
                  rows: [],
                  command: mode.commitReturnsRollback ? "ROLLBACK" : "COMMIT",
                };
              }
              if (sqlText === "ROLLBACK") {
                if (mode.failRollback) {
                  throw new Error("simulated ROLLBACK socket failure");
                }
                return { rows: [], command: "ROLLBACK" };
              }
              return { rows: [] };
            }) as VaultAdminClient["query"],
            release(err?: Error | boolean) {
              releaseArgs.push(err);
            },
          };
        },
      };
      return { mockPool, releaseArgs };
    };

    // 1. Failed BEGIN -> client evicted (release(true))
    const failedBegin = makeMockAdminPool({ failBegin: true });
    await expect(
      rewrap(2, { db: failedBegin.mockPool, keyring: keyringV1V2 }),
    ).rejects.toThrow(/simulated BEGIN failure/);
    expect(failedBegin.releaseArgs).toEqual([true]);

    // 2. Failed UPDATE + failed ROLLBACK -> client evicted (release(true))
    const failedRollback = makeMockAdminPool({
      failUpdate: "generic",
      failRollback: true,
    });
    await expect(
      rewrap(2, { db: failedRollback.mockPool, keyring: keyringV1V2 }),
    ).rejects.toThrow(/simulated UPDATE failure/);
    expect(failedRollback.releaseArgs).toEqual([true]);

    // 3. Wrap-nonce conflict + failed ROLLBACK -> throws NonceReuseError AND still evicts client (release(true))
    const failedNonceRollback = makeMockAdminPool({
      failUpdate: "wrap_nonce",
      failRollback: true,
    });
    await expect(
      rewrap(2, { db: failedNonceRollback.mockPool, keyring: keyringV1V2 }),
    ).rejects.toBeInstanceOf(NonceReuseError);
    expect(failedNonceRollback.releaseArgs).toEqual([true]);

    // 4. Failed UPDATE + clean ROLLBACK -> healthy client returned to pool (release(false))
    const cleanRollback = makeMockAdminPool({
      failUpdate: "generic",
      failRollback: false,
    });
    await expect(
      rewrap(2, { db: cleanRollback.mockPool, keyring: keyringV1V2 }),
    ).rejects.toThrow(/simulated UPDATE failure/);
    expect(cleanRollback.releaseArgs).toEqual([false]);

    // 5. COMMIT returning ROLLBACK -> rejects with REWRAP_TX_ABORTED and returns clean client (release(false))
    const abortedCommit = makeMockAdminPool({ commitReturnsRollback: true });
    await expect(
      rewrap(2, { db: abortedCommit.mockPool, keyring: keyringV1V2 }),
    ).rejects.toMatchObject({ code: "REWRAP_TX_ABORTED" });
    expect(abortedCommit.releaseArgs).toEqual([false]);
  });

  it("sanitizes JSON.parse errors in loadKeyringFromEnv() so TRESORIUM_KEK_JSON secret bytes never leak", () => {
    const sentinel = "SUPER_SECRET_KEK_MATERIAL_9876543210";
    const prevKekJson = process.env.TRESORIUM_KEK_JSON;
    const prevKekFile = process.env.TRESORIUM_KEK_FILE;
    try {
      delete process.env.TRESORIUM_KEK_FILE;
      process.env.TRESORIUM_KEK_JSON = `{"activeVersion":1,"keys":{"1":${sentinel}`;

      let caught: unknown;
      try {
        loadKeyringFromEnv();
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      const err = caught as Error & { cause?: unknown };
      expect(err.message).toBe("Failed to parse vault KEK keyring JSON");
      expect(err.message).not.toContain(sentinel);
      expect(err.cause).toBeUndefined();
    } finally {
      if (prevKekJson === undefined) delete process.env.TRESORIUM_KEK_JSON;
      else process.env.TRESORIUM_KEK_JSON = prevKekJson;
      if (prevKekFile === undefined) delete process.env.TRESORIUM_KEK_FILE;
      else process.env.TRESORIUM_KEK_FILE = prevKekFile;
    }
  });

  it("classifies missing historical KEK version as 500 VaultError (MISSING_KEK_VERSION, not AuthFailedError) and verifies scope auth BEFORE record ID validation in open()", async () => {
    const keyringV1 = createKeyring({
      activeVersion: 1,
      keys: { 1: kek1 },
    });
    const keyringV2Only = createKeyring({
      activeVersion: 2,
      keys: { 2: kek2 },
    });

    const ownerId = crypto.randomUUID();
    const otherOwnerId = crypto.randomUUID();
    const ownerCtx = await provision(ownerId, { db: bootstrapPool });
    const otherCtx = await provision(otherOwnerId, { db: bootstrapPool });

    const ownerPrivScope = await loadScope(
      adminPool,
      ownerCtx.workspace_id,
      "private",
      ownerId,
    );

    const recordId = crypto.randomUUID();
    const envelope = await withScope(
      ownerCtx,
      (tx) =>
        seal(
          tx,
          ownerPrivScope,
          recordId,
          new TextEncoder().encode("kek-version-classification"),
          { keyring: keyringV1 },
        ),
      { pool: appPool },
    );

    // 1. Opening with a keyring missing KEK v1 must throw 500 VaultError(MISSING_KEK_VERSION), NOT 400 AuthFailedError
    let missingKekErr: unknown;
    try {
      await withScope(
        ownerCtx,
        (tx) =>
          open(tx, ownerPrivScope, recordId, envelope, {
            keyring: keyringV2Only,
          }),
        { pool: appPool },
      );
    } catch (err) {
      missingKekErr = err;
    }
    expect(missingKekErr).toBeInstanceOf(VaultError);
    expect(missingKekErr).not.toBeInstanceOf(AuthFailedError);
    expect(missingKekErr).toMatchObject({
      statusCode: 500,
      code: "MISSING_KEK_VERSION",
    });

    // 2. Unauthorized caller passing a malformed record ID to open() must fail with ForbiddenError (403) BEFORE record-ID validation
    await expect(
      withScope(
        otherCtx,
        (tx) =>
          open(tx, ownerPrivScope, "not-a-valid-uuid", envelope, {
            keyring: keyringV1,
          }),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});
