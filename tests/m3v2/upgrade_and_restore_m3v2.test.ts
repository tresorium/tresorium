import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  resolvePinnedAgeBinary,
} from "../../apps/api/src/age.js";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import { createBusinessWorkspaceDetailed } from "../../apps/api/src/business.js";
import {
  createDiskStorageBackend,
  put as putDocument,
} from "../../apps/api/src/documents/store.js";
import { saveVaultItem } from "../../apps/api/src/emergency.js";
import { buildEmergencyBundle } from "../../apps/api/src/emergencyExport.js";
import {
  exportAll,
  replayWealthDaysFromExport,
} from "../../apps/api/src/export.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  NON_EXPORTED_SCOPED_EMPTY_CHECK_TABLES,
  planRestore,
  restoreArchive,
  validateEmergencyBundleImportJson,
} from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import {
  createKeyring,
  type KekKeyring,
  open as openVaultEnvelope,
  rewrap,
  seal as sealVaultEnvelope,
} from "../../apps/api/src/vault.js";
import type { ExportManifestDto } from "../../packages/contracts/src/http.js";
import {
  computeTransactionFingerprint,
  type Ctx,
  type Day,
  type Id,
  type Period,
  type Scope,
  setEnabledModules,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import {
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { upsertMarketQuote } from "../../packages/providers/src/fx.js";
import roundtripFixture from "../fixtures/m3v2/roundtrip.json" with { type: "json" };
import {
  createTestDatabase,
  type TestDatabase,
} from "../pg.js";
import {
  assertBijectiveGraphParity,
  assertNoSecretsReactivatedInWorkspace,
  buildBijectiveTargetToSourceMap,
  captureNormalizedWorkspaceGraph,
  captureSchemaFingerprint,
  collectBytes,
  compareSchemaFingerprints,
  copyOriginalMigrationsUpTo,
  unzipAllEntries,
  verifyRoundTrip,
  type VerifyRoundTripOptions,
  type VerifyRoundTripResult,
} from "./upgrade.js";

export { verifyRoundTrip, type VerifyRoundTripOptions, type VerifyRoundTripResult };

const execFileAsync = promisify(execFile);

const ORIGIN = "http://localhost:3562";
const PASSWORD = "UpgradeRoundTrip-Password-2026!";

async function rezipEntries(
  entries: ReadonlyMap<string, Uint8Array>,
): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [name, data] of entries.entries()) {
    await writer.add(name, new Uint8ArrayReader(data));
  }
  return writer.close();
}

function minimalPdfBytes(label: string): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\n% ${label}\n%%EOF\n`,
    "utf8",
  );
}

interface SignedUpUser {
  readonly userId: Id;
  readonly cookieHeader: string;
  readonly csrfToken: string;
}

function extractCookieHeader(
  setCookies: string | string[] | undefined,
): string {
  const list = Array.isArray(setCookies)
    ? setCookies
    : setCookies
      ? [setCookies]
      : [];
  const pairs: string[] = [];
  for (const raw of list) {
    const first = raw.split(";")[0]?.trim();
    if (first && first.includes("=")) pairs.push(first);
  }
  return pairs.join("; ");
}

function mergeCookieHeaders(existing: string, incoming: string): string {
  const map = new Map<string, string>();
  for (const src of [existing, incoming]) {
    for (const part of src.split(";")) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf("=");
      if (eq > 0) map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

describe("M3v2-62 · M3 (001-028 -> 060) upgrade, schema parity, and full Waves A-E round-trip", () => {
  let db: TestDatabase;
  let tmpRoot: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "tresorium-m62-"));
  }, 120_000);

  afterAll(async () => {
    await db?.cleanup();
    if (tmpRoot) {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it("upgrades an M3 (001-028) database with 2 users, leap day 2024-02-29, Vault canary, and disabled modules to 060 with exact schema parity against a fresh 001-060 DB", async () => {
    const repoMigrationsDir = path.resolve(
      process.cwd(),
      "packages/db/migrations",
    );
    const m3MigrationsDir = path.join(tmpRoot, "migrations-001-028");
    const copiedVersions = await copyOriginalMigrationsUpTo(
      repoMigrationsDir,
      m3MigrationsDir,
      roundtripFixture.migrationUpgrade.m3MaxVersion,
    );
    expect(copiedVersions).toEqual(
      Array.from({ length: 28 }, (_, i) => i + 1),
    );

    // 1. Build DB A on original 001..028 ONLY
    const upgradedUrl = await db.createFreshDatabase();
    const initialMig = await migrate({
      connectionString: upgradedUrl,
      migrationsDir: m3MigrationsDir,
    });
    expect(initialMig.appliedVersions).toEqual(copiedVersions);

    const upAdminPool = db.createPool(upgradedUrl);
    const upAppPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], upgradedUrl),
    );

    const kekV1 = crypto.randomBytes(32);
    const keyringV1 = createKeyring({ activeVersion: 1, keys: { 1: kekV1 } });

    // Seed M3 data (2 users, leap day 2024-02-29, Vault canary, disabled module 'budgets') directly in 001..028 schema
    const ownerId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const wsId = crypto.randomUUID();
    const sharedScopeId = crypto.randomUUID();
    const ownerPrivScopeId = crypto.randomUUID();
    const memberPrivScopeId = crypto.randomUUID();
    const sharedAccId = crypto.randomUUID();
    const ownerPrivAccId = crypto.randomUUID();
    const memberPrivAccId = crypto.randomUUID();

    await upAdminPool.query(
      `INSERT INTO auth."user" (id, name, email, "emailVerified")
       VALUES
         ($1::uuid, 'M3 Owner', 'm3-owner@tresorium.test', true),
         ($2::uuid, 'M3 Member', 'm3-member@tresorium.test', true)`,
      [ownerId, memberId],
    );
    await upAdminPool.query(
      `INSERT INTO public.workspaces (id, name, kind, base_currency, country, timezone, enabled_modules)
       VALUES ($1::uuid, 'M3 Legacy Household', 'household', 'PLN', 'PL', 'Europe/Warsaw', '["investments_net_worth"]'::jsonb)`,
      [wsId],
    );
    await upAdminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES
         ($1::uuid, $2::uuid, 'owner', 'active'),
         ($1::uuid, $3::uuid, 'member', 'active')`,
      [wsId, ownerId, memberId],
    );
    await upAdminPool.query(
      `INSERT INTO public.scopes (id, workspace_id, owner_user_id, visibility)
       VALUES
         ($1::uuid, $4::uuid, $5::uuid, 'shared'),
         ($2::uuid, $4::uuid, $5::uuid, 'private'),
         ($3::uuid, $4::uuid, $6::uuid, 'private')`,
      [sharedScopeId, ownerPrivScopeId, memberPrivScopeId, wsId, ownerId, memberId],
    );
    await upAdminPool.query(
      `INSERT INTO public.accounts (id, workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
       VALUES
         ($1::uuid, $4::uuid, $5::uuid, $8::uuid, 'shared', 'M3 Shared Checking', 'checking', 'PLN', 1000000, '2024-01-01'),
         ($2::uuid, $4::uuid, $6::uuid, $8::uuid, 'private', 'M3 Owner Private', 'checking', 'PLN', 250000, '2024-01-01'),
         ($3::uuid, $4::uuid, $7::uuid, $9::uuid, 'private', 'M3 Member Private', 'checking', 'PLN', 400000, '2024-01-01')`,
      [
        sharedAccId,
        ownerPrivAccId,
        memberPrivAccId,
        wsId,
        sharedScopeId,
        ownerPrivScopeId,
        memberPrivScopeId,
        ownerId,
        memberId,
      ],
    );
    await upAdminPool.query(
      `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title, source)
       VALUES
         ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2024-02-29', 350000, 'PLN', 350000, 'PLN', 'Leap Payroll', 'Salary on leap day 2024-02-29', 'manual'),
         ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2024-03-01', -50000, 'PLN', -50000, 'PLN', 'Groceries', 'Post-leap groceries', 'manual')`,
      [wsId, sharedScopeId, ownerId, sharedAccId],
    );

    const ownerCtx: Ctx = {
      workspace_id: wsId,
      user_id: ownerId,
      role: "owner",
    };
    const sharedScope: Scope = {
      workspace_id: wsId,
      scope_id: sharedScopeId,
      owner_user_id: ownerId,
      visibility: "shared",
    };

    // Seal a Vault canary envelope while still on M3 (028)
    const canaryPlain = Buffer.from(roundtripFixture.vaultCanary.plaintext, "utf8");
    const sealedCanary = await withScope(
      ownerCtx,
      (tx) =>
        sealVaultEnvelope(
          tx,
          sharedScope,
          roundtripFixture.vaultCanary.recordId,
          canaryPlain,
          { keyring: keyringV1 },
        ),
      { pool: upAppPool },
    );

    // 2. Upgrade DB A from 028 -> 060 using real repository migrations
    const expectedAllVersions = await getExpectedMigrationVersions();
    const beforeSet = new Set(initialMig.appliedVersions);
    const upgradeRes = await migrate({
      connectionString: upgradedUrl,
      migrationsDir: repoMigrationsDir,
    });
    expect(upgradeRes.appliedVersions).toEqual(expectedAllVersions);
    const newVersions = upgradeRes.appliedVersions.filter(
      (v) => !beforeSet.has(v),
    );
    expect(newVersions).toEqual(
      expectedAllVersions.filter(
        (v) => v > roundtripFixture.migrationUpgrade.m3MaxVersion,
      ),
    );

    // Second migrate is a strict no-op (0 new versions)
    const afterUpgradeSet = new Set(upgradeRes.appliedVersions);
    const secondMig = await migrate({
      connectionString: upgradedUrl,
      migrationsDir: repoMigrationsDir,
    });
    expect(secondMig.appliedVersions).toEqual(expectedAllVersions);
    const secondNewVersions = secondMig.appliedVersions.filter(
      (v) => !afterUpgradeSet.has(v),
    );
    expect(secondNewVersions).toEqual([]);

    // 3. Build DB B freshly on 001..060 and compare full schema fingerprints
    const freshUrl = await db.createFreshDatabase();
    const freshMig = await migrate({
      connectionString: freshUrl,
      migrationsDir: repoMigrationsDir,
    });
    expect(freshMig.appliedVersions).toEqual(expectedAllVersions);
    const freshAdminPool = db.createPool(freshUrl);

    const upgradedSchema = await captureSchemaFingerprint(upAdminPool);
    const freshSchema = await captureSchemaFingerprint(freshAdminPool);
    const parity = compareSchemaFingerprints(upgradedSchema, freshSchema);
    expect(parity.differences, parity.differences.join("\n")).toEqual([]);
    expect(parity.equal).toBe(true);

    // 4. Verify M3 data, disabled modules, Vault canary key, and offline wealth replay remain valid after upgrade!
    const reopened = await withScope(
      ownerCtx,
      (tx) =>
        openVaultEnvelope(
          tx,
          sharedScope,
          roundtripFixture.vaultCanary.recordId,
          sealedCanary,
          { keyring: keyringV1 },
        ),
      { pool: upAppPool },
    );
    expect(Buffer.from(reopened).toString("utf8")).toBe(
      roundtripFixture.vaultCanary.plaintext,
    );

    // Disabled module stays disabled (opt-in preserved)
    const modRes = await upAdminPool.query<{ enabled_modules: string[] }>(
      `SELECT enabled_modules FROM public.workspaces WHERE id = $1::uuid`,
      [wsId],
    );
    expect(modRes.rows[0]!.enabled_modules).toEqual(["investments_net_worth"]);

    // Backfill & publish wealth_days across leap day 2024-02-29 for both visible scopes, export, and verify offline replay matches
    const ownerPrivScope: Scope = {
      workspace_id: wsId,
      scope_id: ownerPrivScopeId,
      owner_user_id: ownerId,
      visibility: "private",
    };
    const sharedRunId = await backfill(
      ownerCtx,
      sharedScope,
      "2024-02-28",
      "2024-03-02",
      { pool: upAppPool },
    );
    await publish(sharedRunId, { ctx: ownerCtx, pool: upAppPool });
    const privRunId = await backfill(
      ownerCtx,
      ownerPrivScope,
      "2024-02-28",
      "2024-03-02",
      { pool: upAppPool },
    );
    await publish(privRunId, { ctx: ownerCtx, pool: upAppPool });

    const upZip = await collectBytes(
      exportAll(ownerCtx, { pool: upAppPool, view: "all" }),
    );
    const upEntries = await unzipAllEntries(upZip);
    const upReplay = replayWealthDaysFromExport(upEntries, {
      view: "all",
      from: "2024-02-28",
      to: "2024-03-02",
    });
    const day28 = upReplay.days.find((d) => d.day === "2024-02-28")!;
    const day29 = upReplay.days.find((d) => d.day === "2024-02-29")!;
    const day01 = upReplay.days.find((d) => d.day === "2024-03-01")!;
    // Shared 1_000_000 + Owner private 250_000 = 1_250_000 on Feb 28 (Member private 400_000 strictly isolated!)
    expect(String(day28.cashMinor)).toBe("1250000");
    // Feb 29 leap day +350_000 = 1_600_000
    expect(String(day29.cashMinor)).toBe("1600000");
    // Mar 1 -50_000 = 1_550_000
    expect(String(day01.cashMinor)).toBe("1550000");
  }, 120_000);

  it("rejects broken FK, corrupt ZIP, foreign/mismatched scope, and non-empty target with broker credentials/checkpoints while leaving target DB empty", async () => {
    const dbUrl = await db.createFreshDatabase();
    const mig = await migrate({
      connectionString: dbUrl,
    });
    expect(mig.appliedVersions).toEqual(await getExpectedMigrationVersions());
    const adminPool = db.createPool(dbUrl);
    const appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    const bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    const auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );

    const ownerId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO auth."user" (id, name, email, "emailVerified")
       VALUES ($1::uuid, 'Reject Owner', 'reject-m62@tresorium.test', true)`,
      [ownerId],
    );
    const srcWs = await createHouseholdWorkspace(
      ownerId,
      { name: "Src M62", baseCurrency: "PLN", country: "PL", timezone: "Europe/Warsaw" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const tgtWs = await createHouseholdWorkspace(
      ownerId,
      { name: "Tgt M62", baseCurrency: "PLN", country: "PL", timezone: "Europe/Warsaw" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const srcCtx: Ctx = { workspace_id: srcWs.workspace.id, user_id: ownerId, role: "owner" };
    const tgtCtx: Ctx = { workspace_id: tgtWs.workspace.id, user_id: ownerId, role: "owner" };

    // Seed one account & tx in source workspace
    const srcScope = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared'`,
      [srcWs.workspace.id],
    );
    const accId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO public.accounts (id, workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', 'Src Acc', 'checking', 'PLN', 100000, '2026-01-01')`,
      [accId, srcWs.workspace.id, srcScope.rows[0]!.id, ownerId],
    );
    await adminPool.query(
      `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title, source)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-01-15', -1000, 'PLN', -1000, 'PLN', 'Shop', 'Buy', 'manual')`,
      [srcWs.workspace.id, srcScope.rows[0]!.id, ownerId, accId],
    );

    const validZip = await collectBytes(
      exportAll(srcCtx, { pool: appPool, view: "all" }),
    );
    const validEntries = await unzipAllEntries(validZip);

    // 1. Corrupt ZIP -> rejected
    const badZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0x11]);
    await expect(
      planRestore(tgtCtx, badZip, { pool: appPool, includePrivate: true, includeShared: true }),
    ).rejects.toMatchObject({ statusCode: 422 });

    // 2. Broken FK (transaction references non-existent account UUID) -> rejected
    const brokenEntries = new Map(validEntries);
    const txsJson = JSON.parse(
      Buffer.from(brokenEntries.get("transactions.json")!).toString("utf8"),
    ) as Array<Record<string, unknown>>;
    txsJson[0]!.account_id = crypto.randomUUID();
    const brokenTxBytes = Buffer.from(JSON.stringify(txsJson, null, 2), "utf8");
    brokenEntries.set("transactions.json", brokenTxBytes);
    // Update manifest hash for transactions.json so failure is strictly FK validation, not hash mismatch
    const brokenManifest = JSON.parse(
      Buffer.from(brokenEntries.get("manifest.json")!).toString("utf8"),
    ) as { files: Array<{ path: string; sha256: string; bytes: number }> };
    const txFileEntry = brokenManifest.files.find((f) => f.path === "transactions.json")!;
    txFileEntry.sha256 = crypto.createHash("sha256").update(brokenTxBytes).digest("hex");
    txFileEntry.bytes = brokenTxBytes.byteLength;
    brokenEntries.set(
      "manifest.json",
      Buffer.from(JSON.stringify(brokenManifest, null, 2), "utf8"),
    );
    const brokenFkZip = await rezipEntries(brokenEntries);
    await expect(
      planRestore(tgtCtx, brokenFkZip, { pool: appPool, includePrivate: true, includeShared: true }),
    ).rejects.toMatchObject({ code: "ARCHIVE_FOREIGN_KEY_ERROR" });

    // 3. Foreign/mismatched scope (private-only archive restored with only shared scope requested, or wrong workspace kind)
    const bizWs = await createBusinessWorkspaceDetailed(
      ownerId,
      "Wrong Kind Biz",
      "PL",
      "5260250995",
      {
        bootstrapDb: bootstrapPool,
        scopePool: appPool,
        keyring: createKeyring({ activeVersion: 1, keys: { 1: crypto.randomBytes(32) } }),
        auditDb: auditPool,
      },
    );
    const bizCtx: Ctx = { workspace_id: bizWs.workspace.id, user_id: ownerId, role: "owner" };
    await expect(
      planRestore(bizCtx, validZip, { pool: appPool, includePrivate: true, includeShared: true }),
    ).rejects.toMatchObject({ statusCode: 409 });

    // Confirm target DB has ZERO accounts or transactions written
    const tgtCount = await adminPool.query<{ a: string; t: string }>(
      `SELECT
         (SELECT COUNT(*)::text FROM public.accounts WHERE workspace_id = $1::uuid) AS a,
         (SELECT COUNT(*)::text FROM public.transactions WHERE workspace_id = $1::uuid) AS t`,
      [tgtWs.workspace.id],
    );
    expect(Number(tgtCount.rows[0]!.a)).toBe(0);
    expect(Number(tgtCount.rows[0]!.t)).toBe(0);

    // Verify target DB empty check includes broker_credentials, broker_checkpoints, emergency_items & bank_provider_credentials
    expect(NON_EXPORTED_SCOPED_EMPTY_CHECK_TABLES).toContain("broker_credentials");
    expect(NON_EXPORTED_SCOPED_EMPTY_CHECK_TABLES).toContain("broker_checkpoints");
    expect(NON_EXPORTED_SCOPED_EMPTY_CHECK_TABLES).toContain("emergency_items");
    expect(NON_EXPORTED_SCOPED_EMPTY_CHECK_TABLES).toContain("bank_provider_credentials");

    // 4a. Pure non-exported scoped table ALONE (emergency_items, ZERO rows in any exported table) -> rejected!
    const tgtPrivScope = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid`,
      [tgtWs.workspace.id, ownerId],
    );
    const tgtKeyRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.key_versions (workspace_id, scope_id, owner_user_id, visibility, dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 1, 1, $4::bytea, $5::bytea, $6::bytea)
       RETURNING id`,
      [
        tgtWs.workspace.id,
        tgtPrivScope.rows[0]!.id,
        ownerId,
        Buffer.alloc(32, 0xaa),
        Buffer.alloc(12, 0xbb),
        Buffer.alloc(16, 0xcc),
      ],
    );
    const tgtKeyId = tgtKeyRes.rows[0]!.id;
    await adminPool.query(
      `INSERT INTO public.emergency_items (workspace_id, scope_id, owner_user_id, visibility, section, key_id, dek_version, nonce, tag, ciphertext)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'banks', $4::uuid, 1, decode('00112233445566778899aabb', 'hex'), decode('00112233445566778899aabbccddeeff', 'hex'), decode('deadbeef', 'hex'))`,
      [tgtWs.workspace.id, tgtPrivScope.rows[0]!.id, ownerId, tgtKeyId],
    );
    await expect(
      planRestore(tgtCtx, validZip, { pool: appPool, includePrivate: true, includeShared: false }),
    ).rejects.toMatchObject({ statusCode: 409, code: "RESTORE_TARGET_NOT_EMPTY" });
    await adminPool.query(
      `DELETE FROM public.emergency_items WHERE workspace_id = $1::uuid`,
      [tgtWs.workspace.id],
    );

    // 4b. Pure non-exported credential table ALONE (bank_provider_credentials on shared scope, ZERO rows in any exported table) -> rejected!
    const tgtSharedScope = await adminPool.query<{ id: string; owner_user_id: string }>(
      `SELECT id, owner_user_id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared'`,
      [tgtWs.workspace.id],
    );
    const tgtSharedKeyRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.key_versions (workspace_id, scope_id, owner_user_id, visibility, dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 1, 1, $4::bytea, $5::bytea, $6::bytea)
       RETURNING id`,
      [
        tgtWs.workspace.id,
        tgtSharedScope.rows[0]!.id,
        tgtSharedScope.rows[0]!.owner_user_id,
        crypto.randomBytes(32),
        crypto.randomBytes(12),
        crypto.randomBytes(16),
      ],
    );
    await adminPool.query(
      `INSERT INTO public.bank_provider_credentials (workspace_id, scope_id, owner_user_id, visibility, provider, app_id, secret_key_id, secret_dek_version, secret_nonce, secret_tag, secret_ciphertext, configured_by_user_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'enable_banking', 'test-eb-app', $4::uuid, 1, decode('00112233445566778899aabb', 'hex'), decode('00112233445566778899aabbccddeeff', 'hex'), decode('deadbeef', 'hex'), $5::uuid)`,
      [
        tgtWs.workspace.id,
        tgtSharedScope.rows[0]!.id,
        tgtSharedScope.rows[0]!.owner_user_id,
        tgtSharedKeyRes.rows[0]!.id,
        ownerId,
      ],
    );
    await expect(
      planRestore(tgtCtx, validZip, { pool: appPool, includePrivate: true, includeShared: true }),
    ).rejects.toMatchObject({ statusCode: 409, code: "RESTORE_TARGET_NOT_EMPTY" });
    await adminPool.query(
      `DELETE FROM public.bank_provider_credentials WHERE workspace_id = $1::uuid`,
      [tgtWs.workspace.id],
    );

    // 4c. Broker credentials + checkpoints (with FK parent broker_connections) -> rejected as non-empty!
    const fakeConnId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO public.broker_connections (id, workspace_id, scope_id, owner_user_id, visibility, provider, status, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'ibkr_flex', 'active', $4::uuid)`,
      [fakeConnId, tgtWs.workspace.id, tgtPrivScope.rows[0]!.id, ownerId],
    );
    await adminPool.query(
      `INSERT INTO public.broker_credentials (workspace_id, scope_id, owner_user_id, visibility, connection_id, key_id, dek_version, nonce, tag, ciphertext)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::text, 1, decode('00112233445566778899aabb', 'hex'), decode('00112233445566778899aabbccddeeff', 'hex'), decode('deadbeef', 'hex'))`,
      [tgtWs.workspace.id, tgtPrivScope.rows[0]!.id, ownerId, fakeConnId, crypto.randomUUID()],
    );
    await expect(
      planRestore(tgtCtx, validZip, { pool: appPool, includePrivate: true, includeShared: false }),
    ).rejects.toMatchObject({ statusCode: 409, code: "RESTORE_TARGET_NOT_EMPTY" });
  }, 120_000);

  it("executes full Waves A-E round-trip (verifyRoundTrip) with KEK rotation, guardian-only allowance, Emergency Vault separate channel, non-redistributable recovery instructions, zero partner/secret leaks, and updated self-hosting docs", async () => {
    const dbUrl = await db.createFreshDatabase();
    const mig = await migrate({
      connectionString: dbUrl,
    });
    expect(mig.appliedVersions).toEqual(await getExpectedMigrationVersions());

    const adminPool = db.createPool(dbUrl);
    const appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    const authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
    );
    const bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    const auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );

    const kek1 = crypto.randomBytes(32);
    const kek2 = crypto.randomBytes(32);
    let activeKeyring: KekKeyring = createKeyring({
      activeVersion: 1,
      keys: { 1: kek1 },
    });

    const srcStorageDir = path.join(tmpRoot, "src-docs");
    const tgtStorageDir = path.join(tmpRoot, "tgt-docs");
    await fsp.mkdir(srcStorageDir, { recursive: true });
    await fsp.mkdir(tgtStorageDir, { recursive: true });
    const srcStorage = createDiskStorageBackend(srcStorageDir);
    const tgtStorage = createDiskStorageBackend(tgtStorageDir);

    const app = await buildServer({
      databaseUrl: dbUrl,
      scopePool: appPool,
      verifyMigrations: false,
      staticDir: false,
      keyring: activeKeyring,
      documentStorage: srcStorage,
      authOptions: {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring: activeKeyring,
        trustedOrigins: [ORIGIN],
        baseURL: ORIGIN,
      },
    });
    await app.ready();

    const signUp = async (email: string, name: string): Promise<SignedUpUser> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { "content-type": "application/json", origin: ORIGIN },
        payload: { email, password: PASSWORD, name },
      });
      expect(res.statusCode).toBe(200);
      const userId = (res.json() as { user: { id: string } }).user.id;
      const c1 = extractCookieHeader(res.headers["set-cookie"]);
      await adminPool.query(
        `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
        [userId],
      );
      const csrfRes = await app.inject({
        method: "GET",
        url: "/api/security/csrf",
        headers: { cookie: c1, origin: ORIGIN },
      });
      return {
        userId,
        cookieHeader: mergeCookieHeaders(
          c1,
          extractCookieHeader(csrfRes.headers["set-cookie"]),
        ),
        csrfToken: (csrfRes.json() as { csrfToken: string }).csrfToken,
      };
    };

    const sessionHeaders = (
      u: SignedUpUser,
      wsId: string,
      extra: Record<string, string> = {},
    ) => ({
      cookie: u.cookieHeader,
      "x-csrf-token": u.csrfToken,
      "x-workspace-id": wsId,
      origin: ORIGIN,
      ...extra,
    });

    try {
      const ownerA = await signUp("ownerA-m62@tresorium.test", "Owner A M62");
      const memberB = await signUp("memberB-m62@tresorium.test", "Member B M62");

      // Source Household workspace + Target empty Household workspace
      const srcWs = await createHouseholdWorkspace(
        ownerA.userId,
        {
          name: roundtripFixture.household.name,
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const srcWsId = srcWs.workspace.id;
      const invTok = await invite(
        { workspace_id: srcWsId, user_id: ownerA.userId, role: "owner" },
        "memberB-m62@tresorium.test",
        "member",
        { pool: appPool, auditDb: auditPool },
      );
      await acceptInvite(memberB.userId, invTok, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });

      const tgtWs = await createHouseholdWorkspace(
        ownerA.userId,
        {
          name: "M62 Target Household PL",
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const tgtWsId = tgtWs.workspace.id;

      const ctxOwnerSrc: Ctx = { workspace_id: srcWsId, user_id: ownerA.userId, role: "owner" };
      const ctxMemberSrc: Ctx = { workspace_id: srcWsId, user_id: memberB.userId, role: "member" };
      const ctxOwnerTgt: Ctx = { workspace_id: tgtWsId, user_id: ownerA.userId, role: "owner" };

      // Enable Waves A-E modules EXCEPT personal_inflation (kept disabled to test disabled-module persistence!)
      await withScope(
        ctxOwnerSrc,
        (tx) =>
          setEnabledModules(tx, [
            "household",
            "budgets",
            "subscriptions_cards",
            "receipts_invoices",
            "investments_net_worth",
            "country_packs",
            "asset_costs",
            "projects",
            "personal_loans",
            "contracts",
            "emergency_vault",
            "family_allowances",
            "data_health",
          ]),
        { pool: appPool },
      );

      // Seed accounts (shared, owner private, member private canary)
      const createAcc = async (
        u: SignedUpUser,
        name: string,
        visibility: "shared" | "private",
        opening: string,
      ) => {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/accounts",
          headers: sessionHeaders(u, srcWsId, {
            "content-type": "application/json",
            "idempotency-key": `m62-acc-${crypto.randomUUID()}`,
          }),
          payload: {
            name,
            kind: "checking",
            currency: "PLN",
            visibility,
            openingBalanceMinor: opening,
            openingBalanceOn: "2024-01-01",
            openingState: "known",
          },
        });
        expect(res.statusCode, `createAcc: ${res.body}`).toBe(201);
        return (res.json() as { account: { id: string } }).account.id;
      };

      const sharedAccId = await createAcc(
        ownerA,
        roundtripFixture.household.accounts.sharedChecking.name,
        "shared",
        roundtripFixture.household.accounts.sharedChecking.openingBalanceMinor,
      );
      const ownerPrivAccId = await createAcc(
        ownerA,
        roundtripFixture.household.accounts.ownerPrivate.name,
        "private",
        roundtripFixture.household.accounts.ownerPrivate.openingBalanceMinor,
      );
      const memberPrivAccId = await createAcc(
        memberB,
        roundtripFixture.secrets.memberBPrivateAccount,
        "private",
        "999900",
      );

      // Seed transactions across leap day 2024-02-29 + Member B private tx
      const postTx = async (
        u: SignedUpUser,
        accountId: string,
        bookedOn: string,
        amountMinor: string,
        payee: string,
        title: string,
      ) => {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/transactions",
          headers: sessionHeaders(u, srcWsId, {
            "content-type": "application/json",
            "idempotency-key": `m62-tx-${crypto.randomUUID()}`,
          }),
          payload: { accountId, bookedOn, amountMinor, payee, title },
        });
        expect(res.statusCode, `postTx: ${res.body}`).toBe(201);
        return (res.json() as { transaction: { id: string } }).transaction.id;
      };

      const leapTxId = await postTx(
        ownerA,
        sharedAccId,
        "2024-02-29",
        "-250000",
        "Kitchen Contractor M62",
        "Leap day kitchen deposit",
      );
      const carTxId = await postTx(
        ownerA,
        sharedAccId,
        "2024-03-01",
        "-45000",
        "Auto Service M62",
        "Oil & brake service",
      );
      // I6: Populate real imported non-null fingerprints on BOTH transactions:
      // - leapTxId: named bank import (source_id present) -> remapped from tx fields
      // - carTxId: anonymous renamed bank import (source_id NULL) with confirmed
      //   booking_confirmations.bank_row_payload preserving original bank payee/title
      const sharedScopeRow = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared' LIMIT 1`,
        [srcWsId],
      );
      const sharedScopeId = sharedScopeRow.rows[0]!.id;
      const leapSrcFp = await computeTransactionFingerprint({
        accountId: sharedAccId,
        currency: "PLN",
        amountMinor: -250000n,
        payee: "Kitchen Contractor M62",
        title: "Leap day kitchen deposit",
      });
      await adminPool.query(
        `UPDATE public.transactions
         SET source = 'csv', source_id = 'm62-bank-ref-leap-01', fingerprint = $2::text
         WHERE id = $1::uuid`,
        [leapTxId, leapSrcFp],
      );
      const origCarBankPayee = "AUTO SERWIS ORIGINAL BANK ROW 42";
      const origCarBankTitle = "CARD PAYMENT 2024-03-01 POS 9912";
      const carOrigBankFp = await computeTransactionFingerprint({
        accountId: sharedAccId,
        currency: "PLN",
        amountMinor: -45000n,
        payee: origCarBankPayee,
        title: origCarBankTitle,
      });
      await adminPool.query(
        `UPDATE public.transactions
         SET source = 'csv', source_id = NULL, fingerprint = $2::text
         WHERE id = $1::uuid`,
        [carTxId, carOrigBankFp],
      );
      const anonBcId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO public.booking_confirmations (
           id, workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, account_id, source, source_ref, row_ref,
           state, bank_row_version, bank_row_payload
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
           $5::uuid, $6::uuid, 'csv', $7::text, $8::text,
           'confirmed', 1, $9::jsonb
         )`,
        [
          anonBcId,
          srcWsId,
          sharedScopeId,
          ownerA.userId,
          carTxId,
          sharedAccId,
          `fp:${carOrigBankFp}`,
          `fp:${carOrigBankFp}:0`,
          JSON.stringify({
            booked: "2024-03-01",
            occurred: "2024-03-01",
            amountMinor: "-45000",
            currency: "PLN",
            payee: origCarBankPayee,
            title: origCarBankTitle,
            sourceId: null,
            fingerprint: carOrigBankFp,
          }),
        ],
      );
      // Named-source confirmation AND secondary review_required confirmation with bank_row_payload
      // so I6 verifies EVERY booking_confirmations.bank_row_payload.fingerprint independently!
      const namedBcId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO public.booking_confirmations (
           id, workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, account_id, source, source_ref, row_ref,
           state, bank_row_version, bank_row_payload
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
           $5::uuid, $6::uuid, 'csv', 'm62-bank-ref-leap-01', 'm62-bank-ref-leap-01',
           'confirmed', 1, $7::jsonb
         )`,
        [
          namedBcId,
          srcWsId,
          sharedScopeId,
          ownerA.userId,
          leapTxId,
          sharedAccId,
          JSON.stringify({
            booked: "2024-02-29",
            occurred: "2024-02-29",
            amountMinor: "-250000",
            currency: "PLN",
            payee: "Kitchen Contractor M62",
            title: "Leap day kitchen deposit",
            sourceId: "m62-bank-ref-leap-01",
            fingerprint: leapSrcFp,
          }),
        ],
      );
      const reviewPayee = "SECONDARY REVIEW BANK ROW";
      const reviewTitle = "UNCONFIRMED IMPORT ROW";
      const reviewBankFp = await computeTransactionFingerprint({
        accountId: sharedAccId,
        currency: "PLN",
        amountMinor: -12345n,
        payee: reviewPayee,
        title: reviewTitle,
      });
      const reviewBcId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO public.booking_confirmations (
           id, workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, account_id, source, source_ref, row_ref,
           state, bank_row_version, bank_row_payload
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
           NULL, $5::uuid, 'csv', $6::text, $7::text,
           'review_required', 1, $8::jsonb
         )`,
        [
          reviewBcId,
          srcWsId,
          sharedScopeId,
          ownerA.userId,
          sharedAccId,
          `fp:${reviewBankFp}`,
          `fp:${reviewBankFp}:0`,
          JSON.stringify({
            booked: "2024-03-02",
            occurred: "2024-03-02",
            amountMinor: "-12345",
            currency: "PLN",
            payee: reviewPayee,
            title: reviewTitle,
            sourceId: null,
            fingerprint: reviewBankFp,
          }),
        ],
      );
      await postTx(
        ownerA,
        ownerPrivAccId,
        "2024-02-29",
        "100000",
        "Owner Bonus M62",
        "Private leap bonus",
      );
      await postTx(
        memberB,
        memberPrivAccId,
        "2024-02-29",
        "-77700",
        roundtripFixture.secrets.memberBPrivatePayee,
        "Member B private expense",
      );

      // Seed Waves A-E entities:
      // 1) Project + allocation
      const projRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: sessionHeaders(ownerA, srcWsId, {
          "content-type": "application/json",
          "idempotency-key": `m62-proj-${crypto.randomUUID()}`,
        }),
        payload: {
          name: roundtripFixture.household.project.name,
          currency: "PLN",
          budgetMinor: roundtripFixture.household.project.budgetMinor,
          visibility: "shared",
        },
      });
      expect(projRes.statusCode, `projRes: ${projRes.body}`).toBe(201);
      const projectId = (projRes.json() as { project: { id: string } }).project.id;

      const projAllocRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${projectId}/parts`,
        headers: sessionHeaders(ownerA, srcWsId, {
          "content-type": "application/json",
          "idempotency-key": `m62-palloc-${crypto.randomUUID()}`,
        }),
        payload: {
          partKind: "expense",
          transactionId: leapTxId,
          minor: roundtripFixture.household.project.allocatedMinor,
          currency: "PLN",
        },
      });
      expect(projAllocRes.statusCode, `projAllocRes: ${projAllocRes.body}`).toBe(201);

      // 2) Vehicle + asset_cost_part
      const vehRes = await app.inject({
        method: "POST",
        url: "/api/v1/assets/properties",
        headers: sessionHeaders(ownerA, srcWsId, {
          "content-type": "application/json",
          "idempotency-key": `m62-veh-${crypto.randomUUID()}`,
        }),
        payload: {
          assetKind: "vehicle",
          name: roundtripFixture.household.vehicle.name,
          currency: "PLN",
          acquiredOn: "2024-01-01",
          acquisitionCostMinor: roundtripFixture.household.vehicle.acquisitionCostMinor,
          visibility: "shared",
        },
      });
      expect(vehRes.statusCode, `vehRes: ${vehRes.body}`).toBe(201);
      const vehicleId = (vehRes.json() as { property: { id: string } }).property.id;

      const partRes = await app.inject({
        method: "PUT",
        url: `/api/v1/transactions/${carTxId}/asset-parts`,
        headers: sessionHeaders(ownerA, srcWsId, {
          "content-type": "application/json",
          "idempotency-key": `m62-part-${crypto.randomUUID()}`,
        }),
        payload: {
          revision: "1",
          parts: [
            {
              assetId: vehicleId,
              kind: "service",
              minor: roundtripFixture.household.vehicle.serviceCostMinor,
            },
          ],
        },
      });
      expect(partRes.statusCode, `partRes: ${partRes.body}`).toBe(200);

      // 3) Personal loan (IOU)
      const iouRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: sessionHeaders(ownerA, srcWsId, {
          "content-type": "application/json",
          "idempotency-key": `m62-iou-${crypto.randomUUID()}`,
        }),
        payload: {
          kind: "lent",
          partyAlias: roundtripFixture.household.personalLoan.counterparty,
          principalMinor: roundtripFixture.household.personalLoan.principalMinor,
          currency: "PLN",
          occurredOn: "2024-02-01",
          dueOn: "2026-06-01",
          visibility: "shared",
        },
      });
      expect(iouRes.statusCode, `iouRes: ${iouRes.body}`).toBe(201);

      // 4) Contract + notice deadline
      const conRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: sessionHeaders(ownerA, srcWsId, {
          "content-type": "application/json",
          "idempotency-key": `m62-con-${crypto.randomUUID()}`,
        }),
        payload: {
          kind: "telecom",
          name: roundtripFixture.household.contract.title,
          provider: roundtripFixture.household.contract.counterparty,
          startsOn: "2024-01-01",
          endsOn: roundtripFixture.household.contract.endOn,
          noticeCount: 1,
          noticeUnit: "months",
          renewalMinor: roundtripFixture.household.contract.renewalMinor,
          renewalCurrency: "PLN",
          visibility: "shared",
        },
      });
      expect(conRes.statusCode, `conRes: ${conRes.body}`).toBe(201);

      // 5) Family allowance program (Owner A is guardian; Member B is NOT guardian!)
      const allowRes = await app.inject({
        method: "POST",
        url: "/api/v1/allowances",
        headers: sessionHeaders(ownerA, srcWsId, {
          "content-type": "application/json",
          "idempotency-key": `m62-allow-${crypto.randomUUID()}`,
        }),
        payload: {
          alias: roundtripFixture.secrets.childAllowanceAlias,
          currency: "PLN",
          cadence: "weekly",
          defaultGrantMinor: "5000",
          nextOn: "2026-03-22",
          visibility: "shared",
          jars: [{ name: roundtripFixture.secrets.childAllowanceJar, bps: 10000 }],
        },
      });
      expect(allowRes.statusCode, `allowRes: ${allowRes.body}`).toBe(201);

      // 6) Seed encrypted document + document_transaction_link + Emergency Vault item + non-redistributable commercial quote
      let emergencyVaultItemId = "";
      await withScope(
        ctxOwnerSrc,
        async (tx) => {
          const scopeRes = await tx.client.query<{ id: string }>(
            `SELECT id FROM public.scopes
             WHERE workspace_id = app_rls.ctx_workspace_id() AND visibility = 'shared' LIMIT 1`,
          );
          const sharedScope: Scope = {
            workspace_id: srcWsId,
            scope_id: scopeRes.rows[0]!.id,
            owner_user_id: ownerA.userId,
            visibility: "shared",
          };

          const docId = await putDocument(
            tx,
            sharedScope,
            Readable.from([minimalPdfBytes("M62RoundTripReceipt")]),
            {
              storage: srcStorage,
              keyring: activeKeyring,
              docType: "receipt",
              originalFilename: "kitchen-deposit-m62.pdf",
              vendorName: "Kitchen Contractor M62",
              capturedOn: "2024-02-29",
              currency: "PLN",
              totalMinor: 250000n,
            },
          );

          await tx.client.query(
            `INSERT INTO public.document_transaction_links (
               workspace_id, scope_id, owner_user_id, visibility, document_id, transaction_id, allocated_minor
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 250000)`,
            [srcWsId, sharedScope.scope_id, ownerA.userId, docId, leapTxId],
          );

          const savedVault = await saveVaultItem(
            tx,
            sharedScope,
            {
              section: "banks",
              label: "Emergency Bank M62",
              contact: roundtripFixture.secrets.emergencyVaultContact,
              instruction: roundtripFixture.secrets.emergencyVaultInstruction,
              last4: "6262",
              location: null,
              publicAddress: null,
            },
            { keyring: activeKeyring },
          );
          emergencyVaultItemId =
            typeof savedVault === "string"
              ? savedVault
              : (savedVault as { id: string }).id;
        },
        { pool: appPool },
      );

      // Seed AI BYOK key + PAT to verify neither exports nor reactivates
      const putAiRes = await app.inject({
        method: "PUT",
        url: "/api/v1/ai/settings",
        headers: sessionHeaders(ownerA, srcWsId, {
          "content-type": "application/json",
          "idempotency-key": `m62-ai-${crypto.randomUUID()}`,
        }),
        payload: {
          providerMode: "cloud_byok",
          cloudProvider: "openai",
          modelName: "gpt-4.1-mini",
          apiKey: roundtripFixture.secrets.byokAiApiKey,
          consents: { assistant: true },
        },
      });
      expect(putAiRes.statusCode, `putAiRes: ${putAiRes.body}`).toBe(200);

      // Seed a portfolio + trade + non-redistributable commercial quote (twelve_data) + permitted quote
      const portRes = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: sessionHeaders(ownerA, srcWsId, {
          "content-type": "application/json",
          "idempotency-key": `m62-port-${crypto.randomUUID()}`,
        }),
        payload: {
          name: "M62 Brokerage EUR",
          currency: "EUR",
          taxWrapper: "taxable",
          visibility: "shared",
        },
      });
      expect(portRes.statusCode, `portRes: ${portRes.body}`).toBe(201);
      const portfolioId = (portRes.json() as { portfolio: { id: string } }).portfolio.id;

      const tradeRes = await app.inject({
        method: "POST",
        url: "/api/v1/trades",
        headers: sessionHeaders(ownerA, srcWsId, {
          "content-type": "application/json",
          "idempotency-key": `m62-trade-${crypto.randomUUID()}`,
        }),
        payload: {
          portfolioId,
          kind: "buy",
          occurredAt: "2024-02-26T10:00:00Z",
          taxDay: "2024-02-26",
          quantity: { atoms: "10", scale: 0 },
          gross: { minor: "85000", currency: "EUR" },
          fee: { minor: "0", currency: "EUR" },
          instrument: roundtripFixture.quotes.instrument,
        },
      });
      expect(tradeRes.statusCode, `tradeRes: ${tradeRes.body}`).toBe(201);

      await upsertMarketQuote(adminPool, {
        instrument: "equity:XETR:IWDA",
        currency: "EUR",
        effectiveDay: "2024-02-29",
        at: "2024-02-29T17:00:00Z",
        value: { n: 8500n, d: 100n },
        source: "twelve_data",
        basis: "raw",
        tableNumber: null,
      });
      await upsertMarketQuote(adminPool, {
        instrument: "EUR/PLN",
        currency: "PLN",
        effectiveDay: "2024-02-29",
        at: "2024-02-29T12:00:00Z",
        value: { n: 43000n, d: 10000n },
        source: "nbp:table_a",
        basis: "fixing",
        tableNumber: "043/A/NBP/2024",
      });

      // Backfill & publish wealth_days over leap day period for both visible scopes
      const srcScopesRes = await adminPool.query<{ id: string; visibility: "private" | "shared" }>(
        `SELECT id, visibility FROM public.scopes
         WHERE workspace_id = $1::uuid
           AND (visibility = 'shared' OR owner_user_id = $2::uuid)`,
        [srcWsId, ownerA.userId],
      );
      for (const sc of srcScopesRes.rows) {
        const scObj: Scope = {
          workspace_id: srcWsId,
          scope_id: sc.id,
          owner_user_id: ownerA.userId,
          visibility: sc.visibility,
        };
        const runId = await backfill(
          ctxOwnerSrc,
          scObj,
          "2024-02-28",
          "2024-03-02",
          { pool: appPool },
        );
        await publish(runId, { ctx: ctxOwnerSrc, pool: appPool });
      }

      // Check guardian-only child allowance isolation on export:
      // Member B (non-guardian!) MUST receive 0 allowance rows!
      const memberZip = await collectBytes(
        exportAll(ctxMemberSrc, {
          pool: appPool,
          view: "all",
          documentStorage: srcStorage,
          keyring: activeKeyring,
        }),
      );
      const memberEntries = await unzipAllEntries(memberZip);
      const memberAllowRaw = memberEntries.get("allowance_programs.json");
      const memberAllowRows = memberAllowRaw
        ? (JSON.parse(Buffer.from(memberAllowRaw).toString("utf8")) as unknown[])
        : [];
      expect(memberAllowRows).toEqual([]);
      expect(
        Buffer.from(memberEntries.get("manifest.json")!).toString("utf8"),
      ).not.toContain(roundtripFixture.secrets.childAllowanceAlias);

      // Check Emergency Vault exports ONLY via its separate re-authenticated age-encrypted channel
      const ageBin = resolvePinnedAgeBinary();
      const ageKeygenBin = path.join(path.dirname(ageBin), "age-keygen");
      const idFile = path.join(tmpRoot, "m62-emergency.key");
      const keygenOut = await execFileAsync(ageKeygenBin, ["-o", idFile]);
      const recipientMatch = /public key:\s*(age1[a-z0-9]+)/i.exec(
        `${keygenOut.stdout}\n${keygenOut.stderr}`,
      );
      expect(recipientMatch).not.toBeNull();
      const ageRecipient = recipientMatch![1]!;

      const emergencyAgeBytes = await buildEmergencyBundle(
        ctxOwnerSrc,
        {
          view: "all",
          amounts: "full",
          locations: false,
          addresses: false,
          ids: [emergencyVaultItemId],
          selectionMode: "explicit",
        },
        1n,
        ageRecipient,
        {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring: activeKeyring,
        },
      );
      expect(
        Buffer.from(emergencyAgeBytes).toString("utf8"),
      ).not.toContain(roundtripFixture.secrets.emergencyVaultInstruction);

      const encPath = path.join(tmpRoot, "m62-emergency.zip.age");
      const decPath = path.join(tmpRoot, "m62-emergency.zip");
      await fsp.writeFile(encPath, emergencyAgeBytes);
      await execFileAsync(ageBin, ["-d", "-i", idFile, "-o", decPath, encPath]);
      const decryptedEmergencyEntries = await unzipAllEntries(
        new Uint8Array(await fsp.readFile(decPath)),
      );
      const rawEmBytes = decryptedEmergencyEntries.get("emergency-vault.json")!;
      validateEmergencyBundleImportJson(rawEmBytes);
      expect(Buffer.from(rawEmBytes).toString("utf8")).toContain(
        roundtripFixture.secrets.emergencyVaultInstruction,
      );

      // Rotate KEK v1 -> v2, retire KEK v1, and run full verifyRoundTrip under KEK v2!
      const transitionKeyring = createKeyring({
        activeVersion: 2,
        keys: { 1: kek1, 2: kek2 },
      });
      await rewrap(2, { db: adminPool, keyring: transitionKeyring });
      activeKeyring = createKeyring({ activeVersion: 2, keys: { 2: kek2 } });

      const rt = await verifyRoundTrip(
        ctxOwnerSrc,
        ctxOwnerTgt,
        { from: "2024-02-28", to: "2024-03-02" },
        {
          pool: appPool,
          adminPool,
          keyring: activeKeyring,
          sourceStorage: srcStorage,
          targetStorage: tgtStorage,
          requireNonNullTransactionFingerprint: true,
          expectedForbiddenSubstrings: [
            roundtripFixture.secrets.memberBPrivateAccount,
            roundtripFixture.secrets.memberBPrivatePayee,
            roundtripFixture.secrets.emergencyVaultInstruction,
            roundtripFixture.secrets.emergencyVaultContact,
            roundtripFixture.secrets.byokAiApiKey,
          ],
        },
      );

      // Verify manifest extensions.m3v2.version=1 limitations & non-redistributable recovery instructions
      const m3v2Ext = rt.manifest.wealth!.extensions!.m3v2!;
      expect(m3v2Ext.version).toBe(1);
      expect(m3v2Ext.limitations.join("\n")).toMatch(/Emergency Vault/i);
      expect(m3v2Ext.limitations.join("\n")).toMatch(/guardian/i);
      expect(
        rt.manifest.wealth!.nonRedistributableSeries.some(
          (s) => s.source === "twelve_data" && s.redistributable === false,
        ),
      ).toBe(true);
      expect(rt.manifest.wealth!.recoveryInstructions.csvImportEndpoint).toBe(
        "/api/v1/quotes/import-csv",
      );

      // Verify Business workspace round-trip (reserves, reserve_payments, original + correction business_invoices, business_cost_allocations)
      const bizSrc = await createBusinessWorkspaceDetailed(
        ownerA.userId,
        roundtripFixture.business.name,
        "PL",
        roundtripFixture.business.taxId,
        {
          bootstrapDb: bootstrapPool,
          scopePool: appPool,
          keyring: activeKeyring,
          auditDb: auditPool,
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
        },
      );
      const bizTgt = await createBusinessWorkspaceDetailed(
        ownerA.userId,
        "M62 Target Studio JDG PL",
        "PL",
        roundtripFixture.business.taxId,
        {
          bootstrapDb: bootstrapPool,
          scopePool: appPool,
          keyring: activeKeyring,
          auditDb: auditPool,
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
        },
      );
      const ctxBizSrc: Ctx = { workspace_id: bizSrc.workspace.id, user_id: ownerA.userId, role: "owner" };
      const ctxBizTgt: Ctx = { workspace_id: bizTgt.workspace.id, user_id: ownerA.userId, role: "owner" };

      await withScope(
        ctxBizSrc,
        (tx) => setEnabledModules(tx, ["business", "receipts_invoices"]),
        { pool: appPool },
      );

      const bizAccRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: sessionHeaders(ownerA, bizSrc.workspace.id, {
          "content-type": "application/json",
          "idempotency-key": `m62-bacc-${crypto.randomUUID()}`,
        }),
        payload: {
          name: "JDG Main PLN",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "1000000",
          openingBalanceOn: "2026-01-01",
          openingState: "known",
        },
      });
      expect(bizAccRes.statusCode).toBe(201);

      const bizResPut = await app.inject({
        method: "PUT",
        url: `/api/v1/business/reserves/${roundtripFixture.business.period}`,
        headers: sessionHeaders(ownerA, bizSrc.workspace.id, {
          "content-type": "application/json",
          "idempotency-key": `m62-bres-${crypto.randomUUID()}`,
        }),
        payload: {
          mode: "manual",
          currency: "PLN",
          reserves: roundtripFixture.business.reserves,
        },
      });
      expect(bizResPut.statusCode).toBe(200);

      // Seed TWO interchangeable original invoices + correction invoice (self-FK corrects_id!)
      // plus a duplicate-SHA256 invoice PDF so we verify per-document unwrapped DEK rotation
      // without collapsing by SHA-256 and verify bijective FK swap detection (I6, I7).
      const duplicatePdfPayload = minimalPdfBytes("OrigInvoiceM62");
      let origInvId1 = "";
      let origInvId2 = "";
      await withScope(
        ctxBizSrc,
        async (tx) => {
          const scRes = await tx.client.query<{ id: string }>(
            `SELECT id FROM public.scopes
             WHERE workspace_id = app_rls.ctx_workspace_id() AND visibility = 'shared' LIMIT 1`,
          );
          const bScope: Scope = {
            workspace_id: bizSrc.workspace.id,
            scope_id: scRes.rows[0]!.id,
            owner_user_id: ownerA.userId,
            visibility: "shared",
          };
          const origDocId1 = await putDocument(
            tx,
            bScope,
            Readable.from([duplicatePdfPayload]),
            {
              storage: srcStorage,
              keyring: activeKeyring,
              docType: "invoice",
              originalFilename: "fv-01-2026.pdf",
              vendorName: "Client M62 Sp. z o.o.",
              capturedOn: "2026-03-10",
              currency: "PLN",
              totalMinor: 123000n,
              netMinor: 100000n,
              vatMinor: 23000n,
              vatRateBps: 2300,
              counterpartyTaxId: "5261040828",
            },
          );
          // Second document with IDENTICAL plaintext bytes (same SHA-256!)
          const origDocId2 = await putDocument(
            tx,
            bScope,
            Readable.from([duplicatePdfPayload]),
            {
              storage: srcStorage,
              keyring: activeKeyring,
              docType: "invoice",
              originalFilename: "fv-02-2026.pdf",
              vendorName: "Client M62 Sp. z o.o.",
              capturedOn: "2026-03-11",
              currency: "PLN",
              totalMinor: 123000n,
              netMinor: 100000n,
              vatMinor: 23000n,
              vatRateBps: 2300,
              counterpartyTaxId: "5261040828",
            },
          );
          const corrDocId = await putDocument(
            tx,
            bScope,
            Readable.from([minimalPdfBytes("CorrInvoiceM62")]),
            {
              storage: srcStorage,
              keyring: activeKeyring,
              docType: "invoice",
              originalFilename: "fvk-01-2026.pdf",
              vendorName: "Client M62 Sp. z o.o.",
              capturedOn: "2026-03-15",
              currency: "PLN",
              totalMinor: 12300n,
              netMinor: 10000n,
              vatMinor: 2300n,
              vatRateBps: 2300,
              counterpartyTaxId: "5261040828",
            },
          );
          origInvId1 = crypto.randomUUID();
          origInvId2 = crypto.randomUUID();
          await tx.client.query(
            `INSERT INTO public.business_invoices (id, workspace_id, scope_id, owner_user_id, visibility, document_id, direction, invoice_number, issued_on, confirmed_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::uuid, 'sale', 'FV/01/2026', '2026-03-10', now())`,
            [origInvId1, bizSrc.workspace.id, bScope.scope_id, ownerA.userId, origDocId1],
          );
          await tx.client.query(
            `INSERT INTO public.business_invoices (id, workspace_id, scope_id, owner_user_id, visibility, document_id, direction, invoice_number, issued_on, confirmed_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::uuid, 'sale', 'FV/02/2026', '2026-03-11', now())`,
            [origInvId2, bizSrc.workspace.id, bScope.scope_id, ownerA.userId, origDocId2],
          );
          await tx.client.query(
            `INSERT INTO public.business_invoices (workspace_id, scope_id, owner_user_id, visibility, document_id, direction, invoice_number, issued_on, corrects_id, confirmed_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'sale', 'FVK/01/2026', '2026-03-15', $5::uuid, now())`,
            [bizSrc.workspace.id, bScope.scope_id, ownerA.userId, corrDocId, origInvId1],
          );
        },
        { pool: appPool },
      );

      const bizRt = await verifyRoundTrip(
        ctxBizSrc,
        ctxBizTgt,
        { from: "2026-03-01", to: "2026-03-31" },
        {
          pool: appPool,
          adminPool,
          keyring: activeKeyring,
          sourceStorage: srcStorage,
          targetStorage: tgtStorage,
          expectNonEmptyWealthDays: false,
        },
      );

      // Negative bijective FK-swap test (I6): swapping `corrects_id` between the two
      // interchangeable original invoices MUST fail assertBijectiveGraphParity!
      const bizSrcScopes = (
        await adminPool.query<{ id: string; visibility: string }>(
          `SELECT id, visibility FROM public.scopes WHERE workspace_id = $1::uuid`,
          [bizSrc.workspace.id],
        )
      ).rows;
      const bizTgtScopes = (
        await adminPool.query<{ id: string; visibility: string }>(
          `SELECT id, visibility FROM public.scopes WHERE workspace_id = $1::uuid`,
          [bizTgt.workspace.id],
        )
      ).rows;
      const bizUuidToSrc = buildBijectiveTargetToSourceMap({
        sourceWorkspaceId: bizSrc.workspace.id,
        targetWorkspaceId: bizTgt.workspace.id,
        sourceUserId: ownerA.userId,
        targetUserId: ownerA.userId,
        sourceScopes: bizSrcScopes,
        targetScopes: bizTgtScopes,
        idMap: bizRt.idMap,
      });
      const bizSrcGraph = await captureNormalizedWorkspaceGraph(
        adminPool,
        bizSrc.workspace.id,
        bizSrcScopes.map((s) => s.id),
      );
      const bizTgtGraph = await captureNormalizedWorkspaceGraph(
        adminPool,
        bizTgt.workspace.id,
        bizTgtScopes.map((s) => s.id),
        { uuidToSource: bizUuidToSrc },
      );
      const swappedInvoices = (bizTgtGraph.tables.business_invoices ?? []).map(
        (rowStr) => {
          const parsed = JSON.parse(rowStr) as Record<string, unknown>;
          if (parsed.corrects_id === origInvId1.toLowerCase()) {
            parsed.corrects_id = origInvId2.toLowerCase();
          }
          return JSON.stringify(parsed);
        },
      ).sort();
      expect(() =>
        assertBijectiveGraphParity(bizSrcGraph, {
          ...bizTgtGraph,
          tables: {
            ...bizTgtGraph.tables,
            business_invoices: swappedInvoices,
          },
        }),
      ).toThrow(/Bijective graph parity failed for table 'business_invoices'/);

      // Negative I6 test B: Cross-row UUID permutation (source A -> source B, source B -> source A)
      // MUST fail global UUID disjointness in buildBijectiveTargetToSourceMap!
      const permA = crypto.randomUUID();
      const permB = crypto.randomUUID();
      expect(() =>
        buildBijectiveTargetToSourceMap({
          sourceWorkspaceId: srcWsId,
          targetWorkspaceId: tgtWsId,
          sourceUserId: ownerA.userId,
          targetUserId: ownerA.userId,
          sourceScopes: bizSrcScopes,
          targetScopes: bizTgtScopes,
          idMap: new Map([
            [permA, permB],
            [permB, permA],
          ]),
        }),
      ).toThrow(/collides with the complete source entity-ID set/i);

      // Negative I6 test C: Substituting another transaction's valid 64-hex target
      // fingerprint (or an arbitrary distinct 64-hex hash) MUST fail exact remapped
      // semantic fingerprint verification!
      const hhSrcScopes = (
        await adminPool.query<{ id: string; visibility: string }>(
          `SELECT id, visibility FROM public.scopes
           WHERE workspace_id = $1::uuid
             AND (visibility = 'shared' OR owner_user_id = $2::uuid)`,
          [srcWsId, ownerA.userId],
        )
      ).rows;
      const hhTgtScopes = (
        await adminPool.query<{ id: string; visibility: string }>(
          `SELECT id, visibility FROM public.scopes
           WHERE workspace_id = $1::uuid
             AND (visibility = 'shared' OR owner_user_id = $2::uuid)`,
          [tgtWsId, ownerA.userId],
        )
      ).rows;
      const hhUuidToSrc = buildBijectiveTargetToSourceMap({
        sourceWorkspaceId: srcWsId,
        targetWorkspaceId: tgtWsId,
        sourceUserId: ownerA.userId,
        targetUserId: ownerA.userId,
        sourceScopes: hhSrcScopes,
        targetScopes: hhTgtScopes,
        idMap: rt.idMap,
      });
      const hhSrcGraph = await captureNormalizedWorkspaceGraph(
        adminPool,
        srcWsId,
        hhSrcScopes.map((s) => s.id),
      );
      const hhTgtGraph = await captureNormalizedWorkspaceGraph(
        adminPool,
        tgtWsId,
        hhTgtScopes.map((s) => s.id),
        { uuidToSource: hhUuidToSrc },
      );
      const leapKey = leapTxId.toLowerCase();
      const carKey = carTxId.toLowerCase();
      const leapTgtFp = hhTgtGraph.transactionFingerprints[leapKey]!;
      const carTgtFp = hhTgtGraph.transactionFingerprints[carKey]!;
      // Confirm carTxId preserved its original bank-row identity despite user rename!
      expect(carTgtFp.preservedBankRow).toBe(true);
      expect(carTgtFp.stored).toBe(carTgtFp.expected);
      expect(carTgtFp.stored).toBe(carTgtFp.bankRowPayloadFingerprint);
      expect(leapTgtFp.stored).toBe(leapTgtFp.expected);
      expect(leapTgtFp.stored).not.toBe(carTgtFp.stored);

      // Swapping valid target fingerprints between leapTxId and carTxId MUST fail!
      expect(() =>
        assertBijectiveGraphParity(
          hhSrcGraph,
          {
            ...hhTgtGraph,
            transactionFingerprints: {
              ...hhTgtGraph.transactionFingerprints,
              [leapKey]: { ...leapTgtFp, stored: carTgtFp.stored },
            },
          },
          { hasScrubbedNonRedistributable: true, requireNonNullTransactionFingerprint: true },
        ),
      ).toThrow(/does not match exact remapped expected fingerprint/i);

      // Substituting an arbitrary distinct 64-hex hash MUST also fail!
      expect(() =>
        assertBijectiveGraphParity(
          hhSrcGraph,
          {
            ...hhTgtGraph,
            transactionFingerprints: {
              ...hhTgtGraph.transactionFingerprints,
              [carKey]: { ...carTgtFp, stored: "a".repeat(64) },
            },
          },
          { hasScrubbedNonRedistributable: true, requireNonNullTransactionFingerprint: true },
        ),
      ).toThrow(/does not match exact remapped expected fingerprint/i);

      // I6 negative checks on booking_confirmations.bank_row_payload.fingerprint:
      // 1) All 3 confirmations (anonymous confirmed, named-source confirmed, secondary review_required)
      //    must be captured and verified with exact remapped fingerprints.
      const anonBcKey = anonBcId.toLowerCase();
      const namedBcKey = namedBcId.toLowerCase();
      const reviewBcKey = reviewBcId.toLowerCase();
      expect(hhTgtGraph.bookingConfirmationPayloadFingerprints[anonBcKey]?.stored).toBe(
        hhTgtGraph.bookingConfirmationPayloadFingerprints[anonBcKey]?.expected,
      );
      expect(hhTgtGraph.bookingConfirmationPayloadFingerprints[namedBcKey]?.stored).toBe(
        hhTgtGraph.bookingConfirmationPayloadFingerprints[namedBcKey]?.expected,
      );
      expect(hhTgtGraph.bookingConfirmationPayloadFingerprints[reviewBcKey]?.stored).toBe(
        hhTgtGraph.bookingConfirmationPayloadFingerprints[reviewBcKey]?.expected,
      );

      // 2) Removing (nulling) anonymous confirmed bank_row_payload.fingerprint MUST fail even when tx fingerprint is intact!
      expect(() =>
        assertBijectiveGraphParity(
          hhSrcGraph,
          {
            ...hhTgtGraph,
            transactionFingerprints: {
              ...hhTgtGraph.transactionFingerprints,
              [carKey]: { ...carTgtFp, bankRowPayloadFingerprint: null },
            },
            bookingConfirmationPayloadFingerprints: {
              ...hhTgtGraph.bookingConfirmationPayloadFingerprints,
              [anonBcKey]: {
                ...hhTgtGraph.bookingConfirmationPayloadFingerprints[anonBcKey]!,
                stored: null,
              },
            },
          },
          { hasScrubbedNonRedistributable: true, requireNonNullTransactionFingerprint: true },
        ),
      ).toThrow(/bank_row_payload\.fingerprint/i);

      // 3) Corrupting named-source confirmation's bank_row_payload.fingerprint MUST fail while transactions.fingerprint stays valid!
      expect(() =>
        assertBijectiveGraphParity(
          hhSrcGraph,
          {
            ...hhTgtGraph,
            bookingConfirmationPayloadFingerprints: {
              ...hhTgtGraph.bookingConfirmationPayloadFingerprints,
              [namedBcKey]: {
                ...hhTgtGraph.bookingConfirmationPayloadFingerprints[namedBcKey]!,
                stored: "b".repeat(64),
              },
            },
          },
          { hasScrubbedNonRedistributable: true, requireNonNullTransactionFingerprint: true },
        ),
      ).toThrow(/bank_row_payload\.fingerprint.*does not match exact remapped expected fingerprint/i);

      // 4) Removing secondary review_required confirmation's bank_row_payload.fingerprint MUST fail!
      expect(() =>
        assertBijectiveGraphParity(
          hhSrcGraph,
          {
            ...hhTgtGraph,
            bookingConfirmationPayloadFingerprints: {
              ...hhTgtGraph.bookingConfirmationPayloadFingerprints,
              [reviewBcKey]: {
                ...hhTgtGraph.bookingConfirmationPayloadFingerprints[reviewBcKey]!,
                stored: null,
              },
            },
          },
          { hasScrubbedNonRedistributable: true, requireNonNullTransactionFingerprint: true },
        ),
      ).toThrow(/must retain a valid 64-hex bank_row_payload\.fingerprint/i);

      // Exhaustively verify zero tokens, AI settings, broker/bank creds, emergency items, or shared settlements reactivated
      await assertNoSecretsReactivatedInWorkspace(adminPool, tgtWsId);
      await assertNoSecretsReactivatedInWorkspace(adminPool, bizTgt.workspace.id);

      // Verify docs/self-hosting.md documents M3 (001-028) -> M3v2 (029-060) upgrade & extensions.m3v2.version=1
      const selfHostingDoc = fs.readFileSync(
        path.resolve(process.cwd(), "docs/self-hosting.md"),
        "utf8",
      );
      expect(selfHostingDoc).toContain("060");
      expect(selfHostingDoc).toContain("029");
      expect(selfHostingDoc).toContain("extensions.m3v2");
      expect(selfHostingDoc).toContain("/api/v1/restore/preview");
      expect(selfHostingDoc).toContain("/api/v1/restore/commit");
    } finally {
      await app.close();
    }
  }, 180_000);

  // ===========================================================================
  // 4. Restore occurrence_key disambiguation (cross-table UUID collision + custom key)
  // ===========================================================================
  it("remaps recognized flow_occurrences.occurrence_key strictly by FK/table under cross-table UUID collision while preserving opaque custom keys verbatim", async () => {
    const dbUrl = await db.createFreshDatabase();
    const mig = await migrate({ connectionString: dbUrl });
    expect(mig.appliedVersions).toEqual(await getExpectedMigrationVersions());

    const adminPool = db.createPool(dbUrl);
    const appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    const bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    const auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );

    const ownerId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO auth."user" (id, name, email, "emailVerified")
       VALUES ($1::uuid, 'OccKey Owner', 'occkey-owner@tresorium.test', true)`,
      [ownerId],
    );

    const srcWs = await createHouseholdWorkspace(
      ownerId,
      {
        name: "M62 Occurrence Key Source WS",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const srcWsId = srcWs.workspace.id;
    const ctxSrc: Ctx = { workspace_id: srcWsId, user_id: ownerId, role: "owner" };
    await withScope(
      ctxSrc,
      (tx) =>
        setEnabledModules(tx, [
          "household",
          "subscriptions_cards",
          "contracts",
        ]),
      { pool: appPool },
    );
    const sharedScopeRes = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.scopes
       WHERE workspace_id = $1::uuid AND visibility = 'shared' LIMIT 1`,
      [srcWsId],
    );
    const sharedScopeId = sharedScopeRes.rows[0]!.id;

    // Seed a scheduled_flow AND a subscription sharing the EXACT SAME source UUID
    // (legal across separate tables!) plus 3 flow_occurrences:
    //  1) subscription:<COLLIDING_UUID>:2026-04-01 (subscription_id = COLLIDING_UUID)
    //  2) scheduled_flow:<COLLIDING_UUID>:2026-04-01 (scheduled_flow_id = COLLIDING_UUID)
    //  3) custom:opaque-ref-<COLLIDING_UUID> (opaque user key containing the same UUID substring!)
    const collidingUuid = crypto.randomUUID();
    const opaqueCustomKey = `custom:opaque-ref-${collidingUuid}`;

    const accId = crypto.randomUUID();
    const pmId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO public.accounts (id, workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', 'OccKey Checking', 'checking', 'PLN', 100000, '2026-01-01')`,
      [accId, srcWsId, sharedScopeId, ownerId],
    );
    await adminPool.query(
      `INSERT INTO public.payment_methods (id, workspace_id, scope_id, owner_user_id, visibility, account_id, holder_user_id, label, kind, last4)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::uuid, $4::uuid, 'OccKey Card', 'virtual', '4242')`,
      [pmId, srcWsId, sharedScopeId, ownerId, accId],
    );
    await adminPool.query(
      `INSERT INTO public.scheduled_flows (
         id, workspace_id, scope_id, owner_user_id, visibility,
         label, kind, amount_minor, currency, cadence, start_on, status
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
         'Colliding Scheduled Flow', 'expense', 5000, 'PLN', 'monthly', '2026-01-01', 'active'
       )`,
      [collidingUuid, srcWsId, sharedScopeId, ownerId],
    );
    await adminPool.query(
      `INSERT INTO public.subscriptions (
         id, workspace_id, scope_id, owner_user_id, visibility, payment_method_id,
         payee, label, amount_minor, currency, cadence, anchor_day, next_due_on, status, source
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::uuid,
         'Colliding Sub Payee', 'Colliding Subscription', 3500, 'PLN', 'monthly', 1, '2026-04-01', 'active', 'manual'
       )`,
      [collidingUuid, srcWsId, sharedScopeId, ownerId, pmId],
    );
    const opaquePrefixedUuidKey = `custom:${collidingUuid}:2026-04-06`;

    await adminPool.query(
      `INSERT INTO public.flow_occurrences (
         workspace_id, scope_id, owner_user_id, visibility,
         occurrence_key, due_on, amount_minor, currency, state,
         scheduled_flow_id, subscription_id
       ) VALUES
         ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::text, '2026-04-01', -3500, 'PLN', 'planned', NULL, $8::uuid),
         ($1::uuid, $2::uuid, $3::uuid, 'shared', $5::text, '2026-04-01', -5000, 'PLN', 'planned', $8::uuid, NULL),
         ($1::uuid, $2::uuid, $3::uuid, 'shared', $6::text, '2026-04-05', -1200, 'PLN', 'planned', $8::uuid, NULL),
         ($1::uuid, $2::uuid, $3::uuid, 'shared', $7::text, '2026-04-06', -1300, 'PLN', 'planned', $8::uuid, NULL)`,
      [
        srcWsId,
        sharedScopeId,
        ownerId,
        `subscription:${collidingUuid}:2026-04-01`,
        `scheduled_flow:${collidingUuid}:2026-04-01`,
        opaqueCustomKey,
        opaquePrefixedUuidKey,
        collidingUuid,
      ],
    );

    const zipBytes = await collectBytes(
      exportAll(ctxSrc, { pool: appPool, view: "all" }),
    );

    const tgtWs = await createHouseholdWorkspace(
      ownerId,
      {
        name: "M62 Occurrence Key Target WS",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const ctxTgt: Ctx = { workspace_id: tgtWs.workspace.id, user_id: ownerId, role: "owner" };

    const plan = await planRestore(ctxTgt, zipBytes, {
      pool: appPool,
      includePrivate: true,
      includeShared: true,
    });
    await withScope(
      ctxTgt,
      (tx) => restoreArchive(tx, ctxTgt, zipBytes, plan.digest, { includePrivate: true, includeShared: true }),
      { pool: appPool },
    );

    const sfRes = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.scheduled_flows WHERE workspace_id = $1::uuid`,
      [tgtWs.workspace.id],
    );
    const subRes = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.subscriptions WHERE workspace_id = $1::uuid`,
      [tgtWs.workspace.id],
    );
    expect(sfRes.rows).toHaveLength(1);
    expect(subRes.rows).toHaveLength(1);
    const restoredSfId = sfRes.rows[0]!.id;
    const restoredSubId = subRes.rows[0]!.id;
    expect(restoredSfId).not.toBe(collidingUuid);
    expect(restoredSubId).not.toBe(collidingUuid);
    expect(restoredSfId).not.toBe(restoredSubId);

    const occRes = await adminPool.query<{
      occurrence_key: string;
      due_on: string;
      scheduled_flow_id: string | null;
      subscription_id: string | null;
    }>(
      `SELECT occurrence_key, to_char(due_on, 'YYYY-MM-DD') AS due_on, scheduled_flow_id, subscription_id
       FROM public.flow_occurrences
       WHERE workspace_id = $1::uuid
       ORDER BY due_on ASC, amount_minor ASC`,
      [tgtWs.workspace.id],
    );
    expect(occRes.rows).toHaveLength(4);

    const subOcc = occRes.rows.find((r) => r.subscription_id !== null);
    const sfOcc = occRes.rows.find((r) => r.scheduled_flow_id !== null && r.due_on === "2026-04-01");
    const customOcc1 = occRes.rows.find((r) => r.due_on === "2026-04-05");
    const customOcc2 = occRes.rows.find((r) => r.due_on === "2026-04-06");
    expect(subOcc).toBeDefined();
    expect(sfOcc).toBeDefined();
    expect(customOcc1).toBeDefined();
    expect(customOcc2).toBeDefined();

    // Subscription key MUST receive subscription's target UUID (never scheduled_flow's!)
    expect(subOcc!.subscription_id).toBe(restoredSubId);
    expect(subOcc!.occurrence_key).toBe(`subscription:${restoredSubId}:2026-04-01`);

    // Scheduled flow key MUST receive scheduled_flow's target UUID (never subscription's!)
    expect(sfOcc!.scheduled_flow_id).toBe(restoredSfId);
    expect(sfOcc!.occurrence_key).toBe(`scheduled_flow:${restoredSfId}:2026-04-01`);

    // Opaque custom keys MUST remain untouched verbatim (no unintentional UUID rewriting!)
    expect(customOcc1!.occurrence_key).toBe(opaqueCustomKey);
    expect(customOcc2!.occurrence_key).toBe(opaquePrefixedUuidKey);
  }, 60_000);
});
