import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  configure as configureZipJs,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  encryptForRecipient,
  resolvePinnedAgeBinary,
  validateAgePublicRecipient,
} from "../../apps/api/src/age.js";
import { saveVaultItem } from "../../apps/api/src/emergency.js";
import {
  buildEmergencyBundle,
  type VaultSelection,
} from "../../apps/api/src/emergencyExport.js";
import { validateEmergencyBundleImportJson } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import { ValidationError } from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

configureZipJs({ useWebWorkers: false });

const execFileAsync = promisify(execFile);
const ORIGIN = "http://localhost:3492";
const RP_ID = "localhost";

function extractSetCookies(
  headers: Record<string, string | string[] | number | undefined>,
): string[] {
  const raw = headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(setCookies: readonly string[]): void {
    for (const raw of setCookies) {
      const firstPart = raw.split(";")[0]?.trim();
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      const lower = raw.toLowerCase();
      if (
        value === "" ||
        lower.includes("max-age=0") ||
        lower.includes("expires=thu, 01 jan 1970")
      ) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

async function generateEphemeralAgeKeypair(
  ageBinPath: string,
  tmpDir: string,
  classic = false,
): Promise<{ identityFile: string; publicRecipient: string }> {
  const keygenBin = path.join(path.dirname(ageBinPath), "age-keygen");
  const identityFile = path.join(
    tmpDir,
    `ephemeral-${crypto.randomUUID()}.key`,
  );
  const args = classic ? ["-pq=false", "-o", identityFile] : ["-o", identityFile];
  await execFileAsync(keygenBin, args, { env: { PATH: "" } });
  const content = await fs.readFile(identityFile, "utf8");
  const match = /^#\s*public key:\s*(\S+)\s*$/m.exec(content);
  if (!match?.[1]) {
    throw new Error("Failed to extract public recipient from age-keygen output");
  }
  return { identityFile, publicRecipient: match[1] };
}

async function decryptAgeOffline(
  ageBinPath: string,
  identityFile: string,
  ciphertext: Uint8Array,
  tmpDir: string,
): Promise<Uint8Array> {
  const inFile = path.join(tmpDir, `in-${crypto.randomUUID()}.age`);
  const outFile = path.join(tmpDir, `out-${crypto.randomUUID()}.zip`);
  await fs.writeFile(inFile, ciphertext);
  try {
    await execFileAsync(
      ageBinPath,
      ["--decrypt", "--identity", identityFile, "--output", outFile, inFile],
      { env: { PATH: "" } },
    );
    return new Uint8Array(await fs.readFile(outFile));
  } finally {
    await fs.rm(inFile, { force: true }).catch(() => undefined);
    await fs.rm(outFile, { force: true }).catch(() => undefined);
  }
}

describe("M3v2-52 · Offline age-encrypted Emergency Vault bundle", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let keyring: KekKeyring;
  let tmpDir: string;
  let ageBinPath: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-age-test-"));
    ageBinPath = resolvePinnedAgeBinary();

    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(56);

    adminPool = db.createPool(db.connectionString);
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
    );

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  async function signUp(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
  ) {
    const email = `${label}-${crypto.randomUUID().slice(0, 8)}@tresorium.test`;
    const password = `StrongPass-${crypto.randomUUID().slice(0, 8)}!1`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      payload: { name: `User ${label}`, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(signUpRes.headers));
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { origin: ORIGIN, cookie: jar.header() },
    });
    expect(csrfRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(csrfRes.headers));
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    const wsRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
      [userId],
    );
    const workspaceId = wsRes.rows[0]!.id;
    const scopesRes = await adminPool.query<{
      id: string;
      visibility: "private" | "shared";
      owner_user_id: string;
    }>(
      "SELECT id, visibility, owner_user_id FROM public.scopes WHERE workspace_id = $1::uuid",
      [workspaceId],
    );
    const privateScope = scopesRes.rows.find(
      (r) => r.visibility === "private" && r.owner_user_id === userId,
    )!;
    const sharedScope = scopesRes.rows.find((r) => r.visibility === "shared")!;

    return {
      userId,
      workspaceId,
      password,
      jar,
      csrfToken,
      privateScope: {
        workspace_id: workspaceId,
        scope_id: privateScope.id,
        owner_user_id: privateScope.owner_user_id,
        visibility: "private" as const,
      },
      sharedScope: {
        workspace_id: workspaceId,
        scope_id: sharedScope.id,
        owner_user_id: sharedScope.owner_user_id,
        visibility: "shared" as const,
      },
    };
  }

  it("rejects plugin recipients, SSH keys, secret keys, flag injection, and invalid checksums; never leaks plaintext ZIP on age failure", async () => {
    const badRecipients = [
      "age1tag1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000000",
      "age1yubikey1qvz225p8029z78f6v7y2g5z0",
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyNotAllowedHere",
      "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ",
      "AGE-SECRET-KEY-PQ-1XXC4XS9DXHZ6TREKQTT3XECY8VNNU7GJ83C3Y49D0GZ3ZUME4JWS6QC3EF",
      "--passphrase",
      "age1invalidchecksum0000000000000000000000000000000000000000000",
    ];
    for (const bad of badRecipients) {
      expect(() => validateAgePublicRecipient(bad)).toThrow(ValidationError);
    }

    const pair = await generateEphemeralAgeKeypair(ageBinPath, tmpDir, false);
    const secretMarker = Buffer.from("PK\x03\x04PLAINTEXT-ZIP-MUST-NEVER-LEAK");
    async function* singleChunk() {
      yield new Uint8Array(secretMarker);
    }
    // Untrusted binary path (wrong SHA-256) must fail closed without returning plaintext (I8)
    await expect(
      encryptForRecipient(singleChunk(), pair.publicRecipient, {
        ageBinaryPath: "/bin/sh",
      }),
    ).rejects.toMatchObject({ code: "AGE_BINARY_UNTRUSTED" });

    let caughtErr: unknown;
    try {
      await encryptForRecipient(singleChunk(), pair.publicRecipient, {
        ageBinaryPath: "/nonexistent/broken/age",
      });
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeDefined();
    expect(String(caughtErr)).not.toContain("PLAINTEXT-ZIP-MUST-NEVER-LEAK");
  });

  it("encrypts Emergency Vault bundle via POST /emergency/bundle, decrypts offline with official age (PQ & classic), verifies SHA-256 hashes, rejects wrong recipient/corrupted tail, and re-validates decrypted JSON on import", async () => {
    let onAfterAuditHook: (() => Promise<void>) | null = null;
    const app = await buildServer({
      logger: false,
      staticDir: false,
      verifyMigrations: false,
      scopePool: appPool,
      keyring,
      emergencyExportOnAfterAudit: async () => {
        const hook = onAfterAuditHook;
        if (hook) {
          await hook();
        }
      },
      authOptions: {
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
        rpID: RP_ID,
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
      },
      rateLimit: false,
    });

    try {
      const ownerA = await signUp(app, "age-owner-a");
      const pqRecipient = await generateEphemeralAgeKeypair(
        ageBinPath,
        tmpDir,
        false,
      );
      const otherRecipient = await generateEphemeralAgeKeypair(
        ageBinPath,
        tmpDir,
        false,
      );
      const classicRecipient = await generateEphemeralAgeKeypair(
        ageBinPath,
        tmpDir,
        true,
      );

      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "enable-vault-52",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["emergency_vault"] },
      });

      const itemId = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        (tx) =>
          saveVaultItem(
            tx,
            ownerA.privateScope,
            {
              section: "banks",
              label: "Emergency Offline Bank Account",
              contact: "Estate desk +48 22 111 22 33",
              instruction: "Bring certified documents to branch",
              last4: "7788",
              location: "Binder shelf 1",
              publicAddress: null,
            },
            { keyring },
          ),
        { pool: appPool },
      );

      // Seed Solana & Arbitrum items (I6: network must round-trip losslessly), unselected account (C2),
      // AND a selectable manual crypto position (C2: must export in BOTH HTML and JSON inside .zip.age!)
      const { solanaItemId, manualCryptoId } = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'UNSELECTED-BUNDLE-ACCOUNT', 'checking', 'PLN', 100000, '2026-01-01')`,
            [
              ownerA.privateScope.workspace_id,
              ownerA.privateScope.scope_id,
              ownerA.privateScope.owner_user_id,
            ],
          );
          const manualPos = await tx.client.query<{ id: string }>(
            `INSERT INTO public.crypto_manual_positions (
               workspace_id, scope_id, owner_user_id, visibility,
               source, trade_kind, chain, coingecko_id, symbol,
               atoms, scale, acquired_at, tax_day
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'manual', 'buy', 'ethereum', 'ethereum', 'ETH-BUNDLE-MANUAL',
               500000000000000000, 18, '2026-01-20T10:00:00Z', '2026-01-20'
             )
             RETURNING id`,
            [
              ownerA.privateScope.workspace_id,
              ownerA.privateScope.scope_id,
              ownerA.privateScope.owner_user_id,
            ],
          );
          const solId = await saveVaultItem(
            tx,
            ownerA.privateScope,
            {
              section: "crypto",
              label: "Solana Treasury Cold Wallet",
              contact: null,
              instruction: "Public watch-only wallet",
              last4: null,
              location: null,
              publicAddress: "So11111111111111111111111111111111111111112",
              network: "solana",
            },
            { keyring },
          );
          return { solanaItemId: solId, manualCryptoId: manualPos.rows[0]!.id };
        },
        { pool: appPool },
      );

      const arbitrumItemId = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        (tx) =>
          saveVaultItem(
            tx,
            ownerA.privateScope,
            {
              section: "crypto",
              label: "Arbitrum L2 Cold Wallet",
              contact: null,
              instruction: "Public L2 watch-only wallet",
              last4: null,
              location: null,
              publicAddress: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
              network: "arbitrum",
            },
            { keyring },
          ),
        { pool: appPool },
      );

      const selection: VaultSelection = {
        view: "mine",
        amounts: "none",
        locations: true,
        addresses: true,
        ids: [itemId, solanaItemId, arbitrumItemId],
        inventoryIds: [manualCryptoId],
      };

      // Reauthenticate with single-use emergency_bundle grant bound to selection + recipient
      const reauthRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "x-workspace-id": ownerA.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          password: ownerA.password,
          exportGrant: {
            purpose: "emergency_bundle",
            params: { ...selection, recipient: pqRecipient.publicRecipient },
          },
        },
      });
      expect(reauthRes.statusCode).toBe(200);
      const grantNonce = (
        reauthRes.json() as { exportGrant: { nonce: string } }
      ).exportGrant.nonce;

      const bundleRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/bundle",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          ...selection,
          recipient: pqRecipient.publicRecipient,
          grantNonce,
        },
      });
      expect(bundleRes.statusCode).toBe(200);
      expect(bundleRes.headers["content-type"]).toContain(
        "application/octet-stream",
      );
      expect(String(bundleRes.headers["cache-control"] ?? "")).toContain(
        "no-store",
      );
      expect(String(bundleRes.headers["content-disposition"] ?? "")).toContain(
        ".zip.age",
      );

      const ageBytes = new Uint8Array(bundleRes.rawPayload);
      // Encrypted payload is real age format, NEVER plaintext ZIP
      expect(Buffer.from(ageBytes.slice(0, 22)).toString("utf8")).toContain(
        "age-encryption.org/v1",
      );
      expect(bundleRes.rawPayload.includes("Emergency Offline Bank Account")).toBe(
        false,
      );

      // 1. Decrypt offline with official age v1.4.0 binary outside Tresorium
      const decryptedZip = await decryptAgeOffline(
        ageBinPath,
        pqRecipient.identityFile,
        ageBytes,
        tmpDir,
      );

      const reader = new ZipReader(new Uint8ArrayReader(decryptedZip));
      const entries = await reader.getEntries();
      const fileBytes = new Map<string, Uint8Array>();
      for (const entry of entries) {
        if (!entry.directory) {
          fileBytes.set(entry.filename, await entry.getData(new Uint8ArrayWriter()));
        }
      }
      await reader.close();

      expect([...fileBytes.keys()].sort()).toEqual([
        "emergency-vault.html",
        "emergency-vault.json",
        "manifest.json",
      ]);

      const manifest = JSON.parse(
        Buffer.from(fileBytes.get("manifest.json")!).toString("utf8"),
      ) as {
        format: string;
        version: string;
        files: Array<{ name: string; sha256: string; bytes: number }>;
      };
      expect(manifest.format).toBe("tresorium-emergency-bundle-v1");
      expect(manifest.files.length).toBe(2);

      for (const f of manifest.files) {
        const raw = fileBytes.get(f.name);
        expect(raw).toBeDefined();
        const hash = crypto.createHash("sha256").update(raw!).digest("hex");
        const expectedHash = f.sha256;
        expect(hash).toEqual(expectedHash);
      }

      // 2. Re-validate decrypted JSON for safe import (valid passes including Solana & Arbitrum network, poisoned or unknown top-level key fails 422)
      const htmlText = Buffer.from(fileBytes.get("emergency-vault.html")!).toString(
        "utf8",
      );
      const jsonBytes = fileBytes.get("emergency-vault.json")!;
      const jsonText = Buffer.from(jsonBytes).toString("utf8");
      // C2: unselected account MUST NOT appear, while selected manual crypto position MUST appear in BOTH HTML and JSON
      expect(htmlText).not.toContain("UNSELECTED-BUNDLE-ACCOUNT");
      expect(jsonText).not.toContain("UNSELECTED-BUNDLE-ACCOUNT");
      expect(htmlText).toContain("ETH-BUNDLE-MANUAL");
      expect(jsonText).toContain("ETH-BUNDLE-MANUAL");

      const validatedImport = validateEmergencyBundleImportJson(jsonBytes);
      expect(validatedImport.items).toHaveLength(3);
      expect(
        validatedImport.items.find((i) => i.label === "Solana Treasury Cold Wallet")
          ?.network,
      ).toBe("solana");
      expect(
        validatedImport.items.find((i) => i.label === "Arbitrum L2 Cold Wallet")
          ?.network,
      ).toBe("arbitrum");

      expect(() =>
        validateEmergencyBundleImportJson(
          JSON.stringify({
            version: "emergency-vault.v1",
            items: [],
            unexpectedField: "should-fail-422",
          }),
        ),
      ).toThrow(ValidationError);

      const poisonedJson = JSON.stringify({
        version: "emergency-vault.v1",
        items: [
          {
            section: "banks",
            label: "Tampered item",
            contact: null,
            instruction: "Bank password: TamperedImportSecret!1",
            last4: "1234",
            location: null,
            publicAddress: null,
          },
        ],
      });
      expect(() => validateEmergencyBundleImportJson(poisonedJson)).toThrow(
        ValidationError,
      );

      // 3. Wrong recipient cannot decrypt -> rejected
      await expect(
        decryptAgeOffline(
          ageBinPath,
          otherRecipient.identityFile,
          ageBytes,
          tmpDir,
        ),
      ).rejects.toThrow();

      // 4. Corrupted tail cannot decrypt -> rejected
      const corrupted = new Uint8Array(ageBytes);
      corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1]! ^ 0xff;
      corrupted[corrupted.length - 2] = corrupted[corrupted.length - 2]! ^ 0xff;
      await expect(
        decryptAgeOffline(
          ageBinPath,
          pqRecipient.identityFile,
          corrupted,
          tmpDir,
        ),
      ).rejects.toThrow();

      // 5. Direct buildEmergencyBundle also works with classic X25519 recipient AND all_in_view includes manual crypto position
      const classicBundle = await buildEmergencyBundle(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        {
          view: "mine",
          amounts: "none",
          locations: true,
          addresses: true,
          selectionMode: "all_in_view",
          ids: [],
          inventoryIds: [],
        },
        1n,
        classicRecipient.publicRecipient,
        { pool: appPool, bootstrapDb: bootstrapPool, keyring },
      );
      const classicDecrypted = await decryptAgeOffline(
        ageBinPath,
        classicRecipient.identityFile,
        classicBundle,
        tmpDir,
      );
      expect(classicDecrypted.byteLength).toBeGreaterThan(100);
      const classicReader = new ZipReader(new Uint8ArrayReader(classicDecrypted));
      const classicEntries = await classicReader.getEntries();
      const classicFiles = new Map<string, string>();
      for (const entry of classicEntries) {
        if (!entry.directory) {
          classicFiles.set(
            entry.filename,
            Buffer.from(await entry.getData(new Uint8ArrayWriter())).toString("utf8"),
          );
        }
      }
      await classicReader.close();
      expect(classicFiles.get("emergency-vault.html")).toContain("ETH-BUNDLE-MANUAL");
      expect(classicFiles.get("emergency-vault.json")).toContain("ETH-BUNDLE-MANUAL");

      // 6. Epoch revocation AFTER audit lock right before release blocks POST /emergency/bundle with zero age bytes leaked (C3)
      const reauthRevokeRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "x-workspace-id": ownerA.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          password: ownerA.password,
          exportGrant: {
            purpose: "emergency_bundle",
            params: { ...selection, recipient: pqRecipient.publicRecipient },
          },
        },
      });
      expect(reauthRevokeRes.statusCode).toBe(200);
      const revokeGrantNonce = (
        reauthRevokeRes.json() as { exportGrant: { nonce: string } }
      ).exportGrant.nonce;

      onAfterAuditHook = async () => {
        await adminPool.query(
          `UPDATE public.memberships SET epoch = epoch + 1 WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
          [ownerA.workspaceId, ownerA.userId],
        );
      };
      try {
        const revokedRes = await app.inject({
          method: "POST",
          url: "/api/v1/emergency/bundle",
          headers: {
            origin: ORIGIN,
            cookie: ownerA.jar.header(),
            "x-csrf-token": ownerA.csrfToken,
            "content-type": "application/json",
          },
          payload: {
            ...selection,
            recipient: pqRecipient.publicRecipient,
            grantNonce: revokeGrantNonce,
          },
        });
        expect(revokedRes.statusCode).toBe(403);
        expect(revokedRes.body).not.toContain("age-encryption.org/v1");
      } finally {
        onAfterAuditHook = null;
      }
    } finally {
      await app.close();
    }
  }, 60_000);
});
