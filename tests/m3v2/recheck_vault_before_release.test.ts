import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveVaultItem } from "../../apps/api/src/emergency.js";
import {
  renderEmergency,
  sendHijackedResponseBytes,
  type VaultSelection,
} from "../../apps/api/src/emergencyExport.js";
import { exportAll } from "../../apps/api/src/export.js";
import { planRestore } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ORIGIN = "http://localhost:3491";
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

describe("M3v2-51 · Emergency Vault user scoping, printable export, reauthentication & pre-release epoch recheck", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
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
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
      },
      payload: {
        name: `User ${label}`,
        email,
        password,
      },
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
      `SELECT id, visibility, owner_user_id
       FROM public.scopes
       WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    const privateScope = scopesRes.rows.find(
      (r) => r.visibility === "private" && r.owner_user_id === userId,
    )!;
    const sharedScope = scopesRes.rows.find((r) => r.visibility === "shared")!;

    return {
      userId,
      workspaceId,
      email,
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

  async function reauthenticateForExport(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string; password: string; workspaceId: string },
    selection: VaultSelection,
    purpose: "emergency_export" | "emergency_bundle" = "emergency_export",
  ): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/security/reauthenticate",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": user.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        password: user.password,
        exportGrant: {
          purpose,
          params: selection,
        },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ok: boolean;
      exportGrant?: { nonce: string; expiresAt: string; requestDigest: string };
    };
    expect(body.ok).toBe(true);
    expect(body.exportGrant?.nonce).toBeTruthy();
    return body.exportGrant!.nonce;
  }

  it("enforces mine/ours/all isolation, 404 on Partner B private ID, fresh reauth (401), PAT denial (403), single-use grant replay (409) & re-issue, epoch recheck (sentBytes=0), and clean offline HTML with sw.js bypass", async () => {
    let onAfterAuditHook: (() => Promise<void>) | null = null;
    let onLockedHandoffHook: (() => Promise<void>) | null = null;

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
      emergencyExportOnLockedHandoff: async () => {
        const hook = onLockedHandoffHook;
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
      const ownerA = await signUp(app, "export-owner-a");
      const partnerB = await signUp(app, "export-partner-b");

      // Add partner B as member of owner A's workspace with private scope
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, 'member', 'active')`,
        [ownerA.workspaceId, partnerB.userId],
      );
      const bScopeRow = await adminPool.query<{ id: string }>(
        `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
         VALUES ($1::uuid, $2::uuid, 'private')
         RETURNING id`,
        [ownerA.workspaceId, partnerB.userId],
      );
      const partnerBPrivateScope = {
        workspace_id: ownerA.workspaceId,
        scope_id: bScopeRow.rows[0]!.id,
        owner_user_id: partnerB.userId,
        visibility: "private" as const,
      };

      // Enable emergency_vault
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "enable-vault-51",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["emergency_vault"] },
      });
      expect(enableRes.statusCode).toBe(200);

      // Seed accounts:
      // 1) Owner A Private Checking (known balance 123,456.78 PLN on 2026-01-01 + pre-opening & future tx excluded)
      // 2) Owner A Unselected Account (must NOT appear when explicit inventoryIds omits it)
      // 3) Owner A Unknown-Opening Account (must NOT display fabricated numeric balance)
      const { ownerAAccountId, unselectedAccountId, unknownAccountId } = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        async (tx) => {
          const a1 = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Owner A Private Checking', 'checking', 'PLN', 'known', 12345678, '2026-01-01')
             RETURNING id`,
            [
              ownerA.privateScope.workspace_id,
              ownerA.privateScope.scope_id,
              ownerA.privateScope.owner_user_id,
            ],
          );
          const a1Id = a1.rows[0]!.id;
          // Pre-opening and far-future posted transactions MUST NOT distort asOf balance (I5)
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency, payee, title, source, status
             )
             VALUES
               ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2025-12-01', 90000000, 'PLN', 'Old', 'Before opening', 'manual', 'posted'),
               ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2099-01-01', 80000000, 'PLN', 'Future', 'After asOf', 'manual', 'posted')`,
            [
              ownerA.privateScope.workspace_id,
              ownerA.privateScope.scope_id,
              ownerA.privateScope.owner_user_id,
              a1Id,
            ],
          );
          const a2 = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'UNSELECTED-PRIVATE-RESERVE', 'savings', 'PLN', 'known', 55555500, '2026-01-01')
             RETURNING id`,
            [
              ownerA.privateScope.workspace_id,
              ownerA.privateScope.scope_id,
              ownerA.privateScope.owner_user_id,
            ],
          );
          const a3 = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Unknown Opening Account', 'checking', 'PLN', 'unknown', 0, '2026-01-01')
             RETURNING id`,
            [
              ownerA.privateScope.workspace_id,
              ownerA.privateScope.scope_id,
              ownerA.privateScope.owner_user_id,
            ],
          );
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency, payee, title, source, status
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-02-01', 7777700, 'PLN', 'Deposit', 'Unreconciled', 'manual', 'posted')`,
            [
              ownerA.privateScope.workspace_id,
              ownerA.privateScope.scope_id,
              ownerA.privateScope.owner_user_id,
              a3.rows[0]!.id,
            ],
          );
          return {
            ownerAAccountId: a1Id,
            unselectedAccountId: a2.rows[0]!.id,
            unknownAccountId: a3.rows[0]!.id,
          };
        },
        { pool: appPool },
      );

      // Seed Owner A private item (with XSS attempt, location, and public crypto address)
      const ownerAPrivateId = await withScope(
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
              label: "OwnerA Cold <script>alert(1)</script> Vault",
              contact: "Estate lawyer +48 22 000 00 00",
              instruction: "Hardware device stored in safe",
              last4: null,
              location: "Basement Wall Safe #7",
              publicAddress: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
            },
            { keyring },
          ),
        { pool: appPool },
      );

      // Seed Shared item
      const sharedItemId = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        (tx) =>
          saveVaultItem(
            tx,
            ownerA.sharedScope,
            {
              section: "banks",
              label: "Household Joint Checking",
              contact: "Joint branch hotline",
              instruction: "Notify branch advisor",
              last4: "4242",
              location: "Office Shelf Binder",
              publicAddress: null,
            },
            { keyring },
          ),
        { pool: appPool },
      );

      // Seed Partner B private item (MUST NEVER appear in Owner A's exports)
      const partnerBPrivateId = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: partnerB.userId,
          role: "member",
        },
        (tx) =>
          saveVaultItem(
            tx,
            partnerBPrivateScope,
            {
              section: "banks",
              label: "PARTNER-B-TOP-SECRET-ACCOUNT",
              contact: "Partner B private banker",
              instruction: "Strictly private to Partner B",
              last4: "9999",
              location: "Partner B safe",
              publicAddress: null,
            },
            { keyring },
          ),
        { pool: appPool },
      );

      // 1. PAT-only call -> 403
      const patRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          name: "Vault Export PAT",
          scopes: ["read:finance", "write:transactions"],
          expiresInDays: 7,
        },
      });
      expect(patRes.statusCode).toBe(201);
      const patToken = (patRes.json() as { token: string }).token;

      const patExportRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          authorization: `Bearer ${patToken}`,
          "content-type": "application/json",
        },
        payload: {
          view: "mine",
          amounts: "none",
          locations: false,
          addresses: false,
          ids: [ownerAPrivateId],
          grantNonce: "pat-cannot-use-nonce-1234567890",
        },
      });
      expect(patExportRes.statusCode).toBe(403);

      // 2. Stale session (without fresh reauth) -> 401
      await adminPool.query(
        `UPDATE auth."session"
         SET "createdAt" = now() - interval '20 minutes'
         WHERE "userId" = $1::uuid`,
        [ownerA.userId],
      );
      const staleRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          view: "mine",
          amounts: "none",
          locations: false,
          addresses: false,
          ids: [ownerAPrivateId],
          grantNonce: "stale-session-nonce-1234567890",
        },
      });
      expect(staleRes.statusCode).toBe(401);

      // 3. View isolation: mine -> only A; ours -> only shared; all -> A + shared; NEVER Partner B
      const mineSel: VaultSelection = {
        view: "mine",
        amounts: "none",
        locations: false,
        addresses: false,
        ids: [],
      };
      const mineNonce = await reauthenticateForExport(app, ownerA, mineSel);
      const mineRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...mineSel, grantNonce: mineNonce },
      });
      expect(mineRes.statusCode).toBe(200);
      expect(mineRes.headers["content-type"]).toContain("text/html");
      expect(String(mineRes.headers["cache-control"] ?? "")).toContain(
        "no-store",
      );
      expect(String(mineRes.headers["content-disposition"] ?? "")).toContain(
        "attachment;",
      );
      const mineHtml = mineRes.body;
      // Escaped HTML (no raw <script>) and zero external resources
      expect(mineHtml).toContain("OwnerA Cold &lt;script&gt;alert(1)&lt;/script&gt; Vault");
      expect(mineHtml).not.toContain("<script>");
      expect(mineHtml).not.toMatch(/https?:\/\//i);
      expect(mineHtml).toContain("@media print");
      // Strictly mine: excludes shared & Partner B
      expect(mineHtml).not.toContain("Household Joint Checking");
      expect(mineHtml).not.toContain("PARTNER-B-TOP-SECRET-ACCOUNT");
      // Default off: locations, addresses, and amounts hidden
      expect(mineHtml).not.toContain("Basement Wall Safe #7");
      expect(mineHtml).not.toContain("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
      expect(mineHtml).not.toContain("123");

      // 4. Replay of consumed grantNonce -> 409!
      const replayRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...mineSel, grantNonce: mineNonce },
      });
      expect(replayRes.statusCode).toBe(409);

      // 5. New reauthentication for the EXACT same parameters -> 200 ALLOWED!
      const mineNonce2 = await reauthenticateForExport(app, ownerA, mineSel);
      expect(mineNonce2).not.toBe(mineNonce);
      const mineRes2 = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...mineSel, grantNonce: mineNonce2 },
      });
      expect(mineRes2.statusCode).toBe(200);

      // 6. Changed parameters vs grant -> 403
      const changedParamNonce = await reauthenticateForExport(app, ownerA, mineSel);
      const changedParamRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...mineSel, locations: true, grantNonce: changedParamNonce },
      });
      expect(changedParamRes.statusCode).toBe(403);

      // 7. ours -> only shared
      const oursSel: VaultSelection = {
        view: "ours",
        amounts: "none",
        locations: false,
        addresses: false,
        ids: [],
      };
      const oursNonce = await reauthenticateForExport(app, ownerA, oursSel);
      const oursRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...oursSel, grantNonce: oursNonce },
      });
      expect(oursRes.statusCode).toBe(200);
      expect(oursRes.body).toContain("Household Joint Checking");
      expect(oursRes.body).not.toContain("OwnerA Cold");
      expect(oursRes.body).not.toContain("PARTNER-B-TOP-SECRET-ACCOUNT");

      // 8. all with opt-in approximate amounts, locations=true, addresses=true AND explicit inventoryIds (C2 + I5)
      // 8a. Ambiguous combined view="all" with empty ids & inventoryIds MUST fail 422!
      const ambiguousAllReauth = await app.inject({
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
            purpose: "emergency_export",
            params: {
              view: "all",
              amounts: "none",
              locations: false,
              addresses: false,
              ids: [],
              inventoryIds: [],
            },
          },
        },
      });
      expect(ambiguousAllReauth.statusCode).toBe(422);

      // 8b. Client-supplied requestDigest override MUST be rejected 422 (I1)
      const forgedDigestReauth = await app.inject({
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
            purpose: "emergency_export",
            requestDigest: "a".repeat(64),
          },
        },
      });
      expect(forgedDigestReauth.statusCode).toBe(422);

      // 8c. Conflicting body workspaceId vs X-Workspace-Id header -> 403 (I2)
      const conflictingWsReauth = await app.inject({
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
            purpose: "emergency_export",
            workspaceId: crypto.randomUUID(),
            params: mineSel,
          },
        },
      });
      expect(conflictingWsReauth.statusCode).toBe(403);

      // 8d. Explicit combined selection includes ONLY selected items & selected accounts; omits UNSELECTED-PRIVATE-RESERVE!
      const allSel: VaultSelection = {
        view: "all",
        amounts: "approximate",
        locations: true,
        addresses: true,
        ids: [ownerAPrivateId, sharedItemId],
        inventoryIds: [ownerAAccountId, unknownAccountId],
      };
      const allNonce = await reauthenticateForExport(app, ownerA, allSel);
      const allRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...allSel, grantNonce: allNonce },
      });
      expect(allRes.statusCode).toBe(200);
      expect(allRes.body).toContain("OwnerA Cold");
      expect(allRes.body).toContain("Household Joint Checking");
      expect(allRes.body).not.toContain("PARTNER-B-TOP-SECRET-ACCOUNT");
      expect(allRes.body).not.toContain("UNSELECTED-PRIVATE-RESERVE");
      expect(allRes.body).toContain("Basement Wall Safe #7");
      expect(allRes.body).toContain("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
      // Canonical balance (I5): excludes pre-opening & future tx -> ~123 000 PLN, unknown stays Unknown
      expect(allRes.body).toContain("123 000 PLN");
      expect(allRes.body).not.toContain("123 456.78");
      expect(allRes.body).toContain("Unknown (opening balance unconfirmed)");
      expect(allRes.body).not.toContain("77 777");
      expect(allRes.body).not.toContain("78 000");

      // 8e. Audit scope attribution check (I9): export & grant audit rows have non-null workspace_id + scope_id
      const auditScopeRows = await adminPool.query<{
        action: string;
        workspace_id: string | null;
        scope_id: string | null;
      }>(
        `SELECT action, workspace_id, scope_id
         FROM public.audit_events
         WHERE action IN ('emergency_vault.export_grant', 'emergency_vault.export_html')
           AND result = 'success'
           AND actor_user_id = $1::uuid`,
        [ownerA.userId],
      );
      expect(auditScopeRows.rows.length).toBeGreaterThanOrEqual(2);
      for (const aRow of auditScopeRows.rows) {
        expect(aRow.workspace_id).toBe(ownerA.workspaceId);
        expect(aRow.scope_id).not.toBeNull();
      }

      // 8f. Concurrent nonce consumption: only 1 request succeeds, the other receives 409 (I7)
      const raceNonce = await reauthenticateForExport(app, ownerA, allSel);
      const [race1, race2] = await Promise.all([
        app.inject({
          method: "POST",
          url: "/api/v1/emergency/export",
          headers: {
            origin: ORIGIN,
            cookie: ownerA.jar.header(),
            "x-csrf-token": ownerA.csrfToken,
            "content-type": "application/json",
          },
          payload: { ...allSel, grantNonce: raceNonce },
        }),
        app.inject({
          method: "POST",
          url: "/api/v1/emergency/export",
          headers: {
            origin: ORIGIN,
            cookie: ownerA.jar.header(),
            "x-csrf-token": ownerA.csrfToken,
            "content-type": "application/json",
          },
          payload: { ...allSel, grantNonce: raceNonce },
        }),
      ]);
      expect([race1.statusCode, race2.statusCode].sort()).toEqual([200, 409]);

      // 8g. Wall-clock clock_timestamp() expiry during FOR UPDATE lock contention -> 401 (I7)
      const templateNonce = await reauthenticateForExport(app, ownerA, allSel);
      const lockExpireNonce = `lock-expire-${crypto.randomBytes(16).toString("hex")}`;
      await adminPool.query(
        `INSERT INTO public.sensitive_export_grants (
           workspace_id, scope_id, owner_user_id, visibility,
           session_digest, request_digest, nonce, created_at, expires_at
         )
         SELECT workspace_id, scope_id, owner_user_id, visibility,
                session_digest, request_digest, $2::text,
                clock_timestamp(), clock_timestamp() + interval '1 second'
         FROM public.sensitive_export_grants
         WHERE nonce = $1::text`,
        [templateNonce, lockExpireNonce],
      );
      const lockClient = await adminPool.connect();
      try {
        await lockClient.query("BEGIN");
        await lockClient.query(
          `SELECT id FROM public.sensitive_export_grants WHERE nonce = $1::text FOR UPDATE`,
          [lockExpireNonce],
        );
        const pendingExpiredExport = app.inject({
          method: "POST",
          url: "/api/v1/emergency/export",
          headers: {
            origin: ORIGIN,
            cookie: ownerA.jar.header(),
            "x-csrf-token": ownerA.csrfToken,
            "content-type": "application/json",
          },
          payload: { ...allSel, grantNonce: lockExpireNonce },
        });
        await new Promise((r) => setTimeout(r, 1200));
        await lockClient.query("COMMIT");
        const expiredAfterWaitRes = await pendingExpiredExport;
        expect(expiredAfterWaitRes.statusCode).toBe(401);
      } finally {
        await lockClient.query("ROLLBACK").catch(() => undefined);
        lockClient.release();
      }

      // 8h. Export STILL works when emergency_vault module is disabled (spec §3.1)
      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "disable-vault-51",
          "content-type": "application/json",
        },
        payload: { enabledModules: [] },
      });
      const disabledNonce = await reauthenticateForExport(app, ownerA, allSel);
      const disabledExportRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...allSel, grantNonce: disabledNonce },
      });
      expect(disabledExportRes.statusCode).toBe(200);
      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "reenable-vault-51",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["emergency_vault"] },
      });

      // 8i. I4 regression: poisoned contracts.policy_number blocks export with 422
      const poisonedContractId = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        async (tx) => {
          const r = await tx.client.query<{ id: string }>(
            `INSERT INTO public.contracts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, starts_on, policy_number
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'Life Policy', 'life_insurance', '2026-01-01', 'password: LeakedPolicySecret99!'
             )
             RETURNING id`,
            [
              ownerA.privateScope.workspace_id,
              ownerA.privateScope.scope_id,
              ownerA.privateScope.owner_user_id,
            ],
          );
          return r.rows[0]!.id;
        },
        { pool: appPool },
      );
      const poisonedPolSel: VaultSelection = {
        view: "mine",
        amounts: "none",
        locations: false,
        addresses: false,
        ids: [],
        inventoryIds: [poisonedContractId],
      };
      const poisonedPolNonce = await reauthenticateForExport(
        app,
        ownerA,
        poisonedPolSel,
      );
      const poisonedPolRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...poisonedPolSel, grantNonce: poisonedPolNonce },
      });
      expect(poisonedPolRes.statusCode).toBe(422);
      expect(poisonedPolRes.body).not.toContain("LeakedPolicySecret99");

      // 8j. C3 regression: account revision drift, ledger balance drift, AND payment_methods addition
      // AFTER audit lock -> 409 & 0 bytes; PLUS live row-level locks HELD THROUGH HTTP handoff!
      // Also C2 manual crypto_manual_positions export + I9 shared-only scope attribution under view="all"!
      const manualCryptoId = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        async (tx) => {
          const r = await tx.client.query<{ id: string }>(
            `INSERT INTO public.crypto_manual_positions (
               workspace_id, scope_id, owner_user_id, visibility,
               source, trade_kind, chain, coingecko_id, symbol,
               atoms, scale, acquired_at, tax_day
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'manual', 'buy', 'solana', 'solana', 'SOL-VAULT-MANUAL',
               1000000000, 9, '2026-01-15T10:00:00Z', '2026-01-15'
             )
             RETURNING id`,
            [
              ownerA.privateScope.workspace_id,
              ownerA.privateScope.scope_id,
              ownerA.privateScope.owner_user_id,
            ],
          );
          return r.rows[0]!.id;
        },
        { pool: appPool },
      );

      // C2: Explicit selection of a crypto_manual_positions ID succeeds (200) and includes symbol
      const manualCryptoSel: VaultSelection = {
        view: "mine",
        amounts: "none",
        locations: false,
        addresses: false,
        ids: [],
        inventoryIds: [manualCryptoId],
      };
      const manualCryptoNonce = await reauthenticateForExport(
        app,
        ownerA,
        manualCryptoSel,
      );
      const manualCryptoRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...manualCryptoSel, grantNonce: manualCryptoNonce },
      });
      expect(manualCryptoRes.statusCode).toBe(200);
      expect(manualCryptoRes.body).toContain("SOL-VAULT-MANUAL");

      // C2: all_in_view also includes crypto_manual_positions
      const allInViewSel: VaultSelection = {
        view: "mine",
        amounts: "none",
        locations: false,
        addresses: false,
        selectionMode: "all_in_view",
        ids: [],
        inventoryIds: [],
      };
      // Temporarily archive the poisoned contract so all_in_view succeeds cleanly
      await adminPool.query(
        `UPDATE public.contracts SET archived_at = now() WHERE id = $1::uuid`,
        [poisonedContractId],
      );
      const allInViewNonce = await reauthenticateForExport(
        app,
        ownerA,
        allInViewSel,
      );
      const allInViewRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...allInViewSel, grantNonce: allInViewNonce },
      });
      expect(allInViewRes.statusCode).toBe(200);
      expect(allInViewRes.body).toContain("SOL-VAULT-MANUAL");

      // I9: Shared-only selection under view="all" MUST attribute audit event ONLY to shared scope!
      const auditCountBeforeShared = await adminPool.query<{ ts: string }>(
        `SELECT now()::text AS ts`,
      );
      const sharedOnlyUnderAllSel: VaultSelection = {
        view: "all",
        amounts: "none",
        locations: false,
        addresses: false,
        ids: [sharedItemId],
        inventoryIds: [],
      };
      const sharedOnlyNonce = await reauthenticateForExport(
        app,
        ownerA,
        sharedOnlyUnderAllSel,
      );
      const sharedOnlyRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...sharedOnlyUnderAllSel, grantNonce: sharedOnlyNonce },
      });
      expect(sharedOnlyRes.statusCode).toBe(200);
      const sharedOnlyAudit = await adminPool.query<{
        scope_id: string | null;
        scope_visibility: string | null;
      }>(
        `SELECT scope_id, scope_visibility
         FROM public.audit_events
         WHERE action = 'emergency_vault.export_html'
           AND result = 'success'
           AND actor_user_id = $1::uuid
           AND created_at >= $2::timestamptz`,
        [ownerA.userId, auditCountBeforeShared.rows[0]!.ts],
      );
      expect(sharedOnlyAudit.rows).toHaveLength(1);
      expect(sharedOnlyAudit.rows[0]!.scope_id).toBe(ownerA.sharedScope.scope_id);
      expect(sharedOnlyAudit.rows[0]!.scope_visibility).toBe("shared");

      // C3: Ledger balance drift from a newly posted transaction (without changing accounts.revision) -> 409!
      const balSel: VaultSelection = {
        view: "mine",
        amounts: "full",
        locations: false,
        addresses: false,
        ids: [],
        inventoryIds: [ownerAAccountId],
      };
      const balDriftNonce = await reauthenticateForExport(app, ownerA, balSel);
      onAfterAuditHook = async () => {
        await adminPool.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-02-10', 250000, 'PLN', 'Concurrent', 'Drift tx', 'manual', 'posted')`,
          [
            ownerA.privateScope.workspace_id,
            ownerA.privateScope.scope_id,
            ownerA.privateScope.owner_user_id,
            ownerAAccountId,
          ],
        );
      };
      const balDriftRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...balSel, grantNonce: balDriftNonce },
      });
      onAfterAuditHook = null;
      expect(balDriftRes.statusCode).toBe(409);
      expect(balDriftRes.body).not.toContain("Owner A Private Checking");

      // C3: Newly added payment_method on selected account after audit -> 409!
      const pmDriftNonce = await reauthenticateForExport(app, ownerA, balSel);
      onAfterAuditHook = async () => {
        await adminPool.query(
          `INSERT INTO public.payment_methods (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, holder_user_id, kind, label, last4
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $3::uuid, 'physical', 'New Card', '9911')`,
          [
            ownerA.privateScope.workspace_id,
            ownerA.privateScope.scope_id,
            ownerA.privateScope.owner_user_id,
            ownerAAccountId,
          ],
        );
      };
      const pmDriftRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...balSel, grantNonce: pmDriftNonce },
      });
      onAfterAuditHook = null;
      expect(pmDriftRes.statusCode).toBe(409);
      expect(pmDriftRes.body).not.toContain("Owner A Private Checking");

      // C3: Prove row-level locks on memberships (FOR SHARE), selected accounts (FOR UPDATE),
      // AND future-dated transactions on selected accounts (FOR SHARE) are GENUINELY HELD during
      // the post-recheck HTTP handoff interval (`onLockedHandoff`)!
      const lockVerifyNonce = await reauthenticateForExport(app, ownerA, balSel);
      let membershipLockBlockedCode: string | null = null;
      let txInsertLockBlockedCode: string | null = null;
      let futureTxUpdateLockBlockedCode: string | null = null;
      onLockedHandoffHook = async () => {
        const c1 = await adminPool.connect();
        try {
          await c1.query("BEGIN");
          await c1.query("SET LOCAL lock_timeout = '150ms'");
          await c1.query(
            `UPDATE public.memberships
             SET epoch = epoch + 1
             WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
            [ownerA.workspaceId, ownerA.userId],
          );
          await c1.query("COMMIT");
        } catch (err) {
          membershipLockBlockedCode = (err as { code?: string }).code ?? "ERR";
          await c1.query("ROLLBACK").catch(() => undefined);
        } finally {
          c1.release();
        }

        const c2 = await adminPool.connect();
        try {
          await c2.query("BEGIN");
          await c2.query("SET LOCAL lock_timeout = '150ms'");
          await c2.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency, payee, title, source, status
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-02-11', 1000, 'PLN', 'Race', 'Locked race', 'manual', 'posted')`,
            [
              ownerA.privateScope.workspace_id,
              ownerA.privateScope.scope_id,
              ownerA.privateScope.owner_user_id,
              ownerAAccountId,
            ],
          );
          await c2.query("COMMIT");
        } catch (err) {
          txInsertLockBlockedCode = (err as { code?: string }).code ?? "ERR";
          await c2.query("ROLLBACK").catch(() => undefined);
        } finally {
          c2.release();
        }

        // Concurrent UPDATE moving existing future-dated (2099-01-01) posted transaction
        // into the asOf balance window MUST also block on FOR SHARE (55P03)!
        const c3 = await adminPool.connect();
        try {
          await c3.query("BEGIN");
          await c3.query("SET LOCAL lock_timeout = '150ms'");
          await c3.query(
            `UPDATE public.transactions
             SET booked_on = '2026-02-01'
             WHERE account_id = $1::uuid AND booked_on = '2099-01-01'`,
            [ownerAAccountId],
          );
          await c3.query("COMMIT");
        } catch (err) {
          futureTxUpdateLockBlockedCode = (err as { code?: string }).code ?? "ERR";
          await c3.query("ROLLBACK").catch(() => undefined);
        } finally {
          c3.release();
        }
      };
      const lockVerifyRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...balSel, grantNonce: lockVerifyNonce },
      });
      onLockedHandoffHook = null;
      expect(lockVerifyRes.statusCode).toBe(200);
      expect(lockVerifyRes.body).toContain("Owner A Private Checking");
      // All three concurrent writers MUST hit PostgreSQL lock_not_available (55P03) while release holds locks!
      expect(membershipLockBlockedCode).toBe("55P03");
      expect(txInsertLockBlockedCode).toBe("55P03");
      expect(futureTxUpdateLockBlockedCode).toBe("55P03");

      // C3 disconnect/premature-close regression for sendHijackedResponseBytes:
      // 1) Already-destroyed raw stream rejects immediately before writeHead
      const destroyedRaw = Object.assign(new EventEmitter(), {
        destroyed: true,
        writableEnded: false,
        writableFinished: false,
        writeHead: () => {
          throw new Error("should not writeHead on destroyed raw stream");
        },
        end: () => {},
      });
      await expect(
        sendHijackedResponseBytes(
          {
            hijack: () => {},
            getHeaders: () => ({}),
            raw: destroyedRaw,
          } as unknown as Parameters<typeof sendHijackedResponseBytes>[0],
          { "content-type": "text/html" },
          new Uint8Array([1, 2, 3]),
        ),
      ).rejects.toThrow(/disconnected/i);

      // 2) Premature 'close' without writableFinished rejects cleanly & removes all listeners
      const prematureCloseRaw = Object.assign(new EventEmitter(), {
        destroyed: false,
        writableEnded: false,
        writableFinished: false,
        writeHead: () => {},
        end: () => {
          setImmediate(() => {
            prematureCloseRaw.destroyed = true;
            prematureCloseRaw.emit("close");
          });
        },
      });
      await expect(
        sendHijackedResponseBytes(
          {
            hijack: () => {},
            getHeaders: () => ({}),
            raw: prematureCloseRaw,
          } as unknown as Parameters<typeof sendHijackedResponseBytes>[0],
          { "content-type": "text/html" },
          new Uint8Array([1, 2, 3]),
        ),
      ).rejects.toThrow(/prematurely/i);
      expect(prematureCloseRaw.listenerCount("error")).toBe(0);
      expect(prematureCloseRaw.listenerCount("close")).toBe(0);
      expect(prematureCloseRaw.listenerCount("finish")).toBe(0);

      // 3) Callback error from raw.end(buf, cb) rejects cleanly
      const cbErrRaw = Object.assign(new EventEmitter(), {
        destroyed: false,
        writableEnded: false,
        writableFinished: false,
        writeHead: () => {},
        end: (_buf: Buffer, cb: (err?: Error | null) => void) => {
          cb(new Error("ECONNRESET simulated"));
        },
      });
      await expect(
        sendHijackedResponseBytes(
          {
            hijack: () => {},
            getHeaders: () => ({}),
            raw: cbErrRaw,
          } as unknown as Parameters<typeof sendHijackedResponseBytes>[0],
          { "content-type": "text/html" },
          new Uint8Array([1, 2, 3]),
        ),
      ).rejects.toThrow(/ECONNRESET simulated/);
      expect(cbErrRaw.listenerCount("error")).toBe(0);
      expect(cbErrRaw.listenerCount("close")).toBe(0);
      expect(cbErrRaw.listenerCount("finish")).toBe(0);

      // 4) Live HTTP socket premature disconnect during locked handoff releases DB locks immediately
      const liveAddr = await app.listen({ port: 0, host: "127.0.0.1" });
      const liveUrl = new URL(liveAddr);
      const liveDisconnectNonce = await reauthenticateForExport(app, ownerA, balSel);
      const abortedBeforeDisconnect = Number(
        (
          await adminPool.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt
             FROM public.audit_events
             WHERE action = 'emergency_vault.export_aborted'
               AND actor_user_id = $1::uuid`,
            [ownerA.userId],
          )
        ).rows[0]!.cnt,
      );
      let clientReqRef: http.ClientRequest | null = null;
      let disconnectHookExecuted = false;
      let liveGotHttpResponse = false;
      onLockedHandoffHook = async () => {
        disconnectHookExecuted = true;
        clientReqRef?.destroy();
        await new Promise((r) => setTimeout(r, 80));
      };
      await new Promise<void>((resolve) => {
        const body = JSON.stringify({ ...balSel, grantNonce: liveDisconnectNonce });
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: Number(liveUrl.port),
            path: "/api/v1/emergency/export",
            method: "POST",
            headers: {
              origin: ORIGIN,
              cookie: ownerA.jar.header(),
              "x-csrf-token": ownerA.csrfToken,
              "content-type": "application/json",
              "content-length": Buffer.byteLength(body),
            },
          },
          () => {
            liveGotHttpResponse = true;
            resolve();
          },
        );
        clientReqRef = req;
        req.on("error", () => resolve());
        req.on("close", () => resolve());
        req.write(body);
        req.end();
      });
      // Give the server handler a brief tick to unwind and commit/rollback after disconnect
      await new Promise((r) => setTimeout(r, 150));
      onLockedHandoffHook = null;
      // Non-vacuous proof: locked handoff hook genuinely ran, destroyed the client socket before any response,
      // aborted the export in audit_events, and released all PostgreSQL row locks immediately!
      expect(disconnectHookExecuted).toBe(true);
      expect(liveGotHttpResponse).toBe(false);
      const abortedAfterDisconnect = Number(
        (
          await adminPool.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt
             FROM public.audit_events
             WHERE action = 'emergency_vault.export_aborted'
               AND actor_user_id = $1::uuid`,
            [ownerA.userId],
          )
        ).rows[0]!.cnt,
      );
      expect(abortedAfterDisconnect).toBeGreaterThan(abortedBeforeDisconnect);
      // Confirm DB row lock on memberships is NOT held (FOR UPDATE NOWAIT succeeds!)
      const postDisconnectClient = await adminPool.connect();
      try {
        await postDisconnectClient.query("BEGIN");
        const r = await postDisconnectClient.query(
          `SELECT epoch FROM public.memberships
           WHERE workspace_id = $1::uuid AND user_id = $2::uuid
           FOR UPDATE NOWAIT`,
          [ownerA.workspaceId, ownerA.userId],
        );
        expect(r.rows).toHaveLength(1);
        await postDisconnectClient.query("ROLLBACK");
      } finally {
        postDisconnectClient.release();
      }

      // C3: Non-owner `member` (Partner B) can also export shared vault entries via lock_caller_membership_for_release
      const memberWsCookie = `${partnerB.jar.header()}; tresorium.workspace_id=${ownerA.workspaceId}`;
      const memberSharedSel: VaultSelection = {
        view: "ours",
        amounts: "none",
        locations: false,
        addresses: false,
        ids: [sharedItemId],
        inventoryIds: [],
      };
      const memberReauthRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: memberWsCookie,
          "x-csrf-token": partnerB.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          password: partnerB.password,
          exportGrant: {
            purpose: "emergency_export",
            params: memberSharedSel,
          },
        },
      });
      expect(memberReauthRes.statusCode).toBe(200);
      const memberGrantNonce = (
        memberReauthRes.json() as { exportGrant: { nonce: string } }
      ).exportGrant.nonce;
      const memberExportRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: memberWsCookie,
          "x-csrf-token": partnerB.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...memberSharedSel, grantNonce: memberGrantNonce },
      });
      expect(memberExportRes.statusCode).toBe(200);
      expect(memberExportRes.body).toContain("Household Joint Checking");

      // Account revision drift AFTER audit lock -> 409 & 0 bytes!
      const driftNonce = await reauthenticateForExport(app, ownerA, allSel);
      onAfterAuditHook = async () => {
        await adminPool.query(
          `UPDATE public.accounts SET revision = revision + 1 WHERE id = $1::uuid`,
          [ownerAAccountId],
        );
      };
      const driftRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...allSel, grantNonce: driftNonce },
      });
      onAfterAuditHook = null;
      expect(driftRes.statusCode).toBe(409);
      expect(driftRes.body).not.toContain("OwnerA Cold");
      expect(driftRes.body).not.toContain("Owner A Private Checking");
      const abortedAudit = await adminPool.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
         FROM public.audit_events
         WHERE action = 'emergency_vault.export_aborted'
           AND actor_user_id = $1::uuid`,
        [ownerA.userId],
      );
      expect(Number(abortedAudit.rows[0]!.cnt)).toBeGreaterThanOrEqual(1);

      // 8k. I2 & I7 regression: multi-workspace cookie parity (`tresorium.workspace_id`) AND
      // empty workspace containing a consumed grant row remains restorable (not bricked!)
      const extraWsRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Second Household Workspace", baseCurrency: "PLN" },
      });
      expect(extraWsRes.statusCode).toBe(201);
      const hhWsId = (extraWsRes.json() as { workspace: { id: string } }).workspace.id;
      const cookieWithHh = `${ownerA.jar.header()}; tresorium.workspace_id=${hhWsId}`;
      const hhSel: VaultSelection = {
        view: "mine",
        amounts: "none",
        locations: false,
        addresses: false,
        ids: [],
      };
      const hhReauth = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: cookieWithHh,
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          password: ownerA.password,
          exportGrant: {
            purpose: "emergency_export",
            params: hhSel,
          },
        },
      });
      expect(hhReauth.statusCode).toBe(200);
      const hhGrantNonce = (
        hhReauth.json() as { exportGrant: { nonce: string } }
      ).exportGrant.nonce;
      const hhExport = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: cookieWithHh,
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...hhSel, grantNonce: hhGrantNonce },
      });
      expect(hhExport.statusCode).toBe(200);

      // Verify empty workspace with that consumed grant row still passes restore plan (I7)
      const exportChunks: Uint8Array[] = [];
      for await (const chunk of exportAll(
        { workspace_id: hhWsId, user_id: ownerA.userId, role: "owner" },
        { view: "all", pool: appPool, bootstrapDb: bootstrapPool, keyring },
      )) {
        exportChunks.push(chunk);
      }
      const emptyZip = new Uint8Array(Buffer.concat(exportChunks));
      const restorePlan = await planRestore(
        { workspace_id: hhWsId, user_id: ownerA.userId, role: "owner" },
        emptyZip,
        { pool: appPool, bootstrapDb: bootstrapPool, keyring },
      );
      expect(restorePlan.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(unselectedAccountId).toBeTruthy();

      // 9. Requesting Partner B's private ID -> 404!
      const foreignSel: VaultSelection = {
        view: "all",
        amounts: "none",
        locations: false,
        addresses: false,
        ids: [partnerBPrivateId],
      };
      const foreignNonce = await reauthenticateForExport(app, ownerA, foreignSel);
      const foreignRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...foreignSel, grantNonce: foreignNonce },
      });
      expect(foreignRes.statusCode).toBe(404);

      // 10. Review Focus #7 & C3: Membership revoked AFTER audit lock right before release -> sentBytes === 0!
      const epochNonce = await reauthenticateForExport(app, ownerA, allSel);
      onAfterAuditHook = async () => {
        await adminPool.query(
          `UPDATE public.memberships
           SET status = 'revoked', epoch = epoch + 1, updated_at = now()
           WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
          [ownerA.workspaceId, ownerA.userId],
        );
      };

      let sentBytes = 0;
      const revokedRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { ...allSel, grantNonce: epochNonce },
      });
      onAfterAuditHook = null;
      expect(revokedRes.statusCode).toBe(403);
      if (String(revokedRes.headers["content-type"] ?? "").includes("text/html")) {
        sentBytes = Buffer.byteLength(revokedRes.body);
      }
      expect(sentBytes).toBe(0);
      expect(revokedRes.body).not.toContain("OwnerA Cold");
      expect(revokedRes.body).not.toContain("Household Joint Checking");

      // Direct renderEmergency also fails with 0 bytes on stale epoch
      let directSentBytes = 0;
      await expect(
        renderEmergency(
          {
            workspace_id: ownerA.workspaceId,
            user_id: ownerA.userId,
            role: "owner",
          },
          allSel,
          1n,
          { pool: appPool, bootstrapDb: bootstrapPool, keyring },
        ).then((buf) => {
          directSentBytes = buf.byteLength;
          return buf;
        }),
      ).rejects.toThrow();
      expect(directSentBytes).toBe(0);

      // 11. Verify PWA service worker explicitly bypasses /api/ and non-GET requests
      const swSource = await fs.readFile(
        path.resolve("apps/web/public/sw.js"),
        "utf8",
      );
      expect(swSource).toContain('"/api/"');
      expect(swSource).toContain('request.method !== "GET"');
      expect(swSource).toContain('cacheControl.includes("no-store")');
      expect(swSource).toContain('disposition.includes("attachment")');
    } finally {
      await app.close();
    }
  }, 60_000);
});
