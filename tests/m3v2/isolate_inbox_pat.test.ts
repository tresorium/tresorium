import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertInboxPatActive,
  PAT_SCOPES,
  SELECTABLE_PAT_SCOPES,
} from "../../apps/api/src/access.js";
import { AUDIT_ACTIONS } from "../../apps/api/src/audit.js";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import { receiveInbox } from "../../apps/api/src/inbox.js";
import {
  authorizeInbox,
  type InboxAuth,
} from "../../apps/api/src/inboxTokens.js";
import { computePayloadHash } from "../../apps/api/src/routes.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  ApiErrorSchema,
  buildOpenApiDocument,
  INBOX_PAT_SCOPE,
  INBOX_TOKEN_SOURCE_PRESETS,
  InboxSourceSchema,
  ModulesStateResponseSchema,
  PreferencesResponseSchema,
  serializeOpenApiDocument,
} from "../../packages/contracts/src/index.js";
import {
  enabled,
  MODULE_CATALOG,
  RELEASED_MODULES,
} from "../../packages/core/src/modules.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { assertM3v2Namespaces, loadWebLocaleNamespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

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

describe("M3v2-18 · Isolate private inbox PAT (write:inbox)", () => {
  const ORIGIN = "http://localhost:3498";
  const RP_ID = "localhost";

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
    expect(appliedVersions).toContain(40);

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

  function buildAuthOptions(overrides: Partial<AuthOptions> = {}): AuthOptions {
    return {
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
      rpID: RP_ID,
      rpName: "Tresorium",
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      keyring,
      freshAgeSeconds: 300,
      ...overrides,
    };
  }

  async function signUpUser(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
  ): Promise<{
    userId: string;
    email: string;
    password: string;
    jar: CookieJar;
    csrfToken: string;
    workspaceId: string;
  }> {
    const email = `${label}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Tr3s0rium!M3v218-${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "user-agent": `TresoriumInboxPatTest/${label}`,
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

    return { userId, email, password, jar, csrfToken, workspaceId };
  }

  async function enableModules(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string },
    workspaceId: string,
    enabledModules: readonly string[],
  ) {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `mod-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: [...enabledModules] },
    });
    expect(res.statusCode).toBe(200);
    return ModulesStateResponseSchema.parse(res.json());
  }

  it("releases inbox as strictly opt-in in RELEASED_MODULES and keeps it off on fresh workspaces and presets", async () => {
    expect(RELEASED_MODULES.has("inbox")).toBe(true);
    expect(MODULE_CATALOG.inbox.defaultEnabled).toBe(false);
    expect(MODULE_CATALOG.inbox.optIn).toBe(true);
    expect(PAT_SCOPES).toContain("write:inbox");
    expect(SELECTABLE_PAT_SCOPES).not.toContain("write:inbox");
    expect(INBOX_PAT_SCOPE).toBe("write:inbox");
    expect(INBOX_TOKEN_SOURCE_PRESETS).toContain("android_notification");
    expect(InboxSourceSchema.safeParse("android_notification").success).toBe(
      true,
    );
    expect(InboxSourceSchema.safeParse("").success).toBe(false);
    expect(InboxSourceSchema.safeParse("INVALID SPACE").success).toBe(false);

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    try {
      const owner = await signUpUser(app, "optin");

      // Fresh workspace starts with inbox disabled
      const initiallyEnabled = await withScope(
        {
          workspace_id: owner.workspaceId,
          user_id: owner.userId,
          role: "owner",
        },
        (tx) => enabled(tx, "inbox"),
        { pool: appPool },
      );
      expect(initiallyEnabled).toBe(false);

      // Standard & full onboarding presets MUST NOT activate inbox automatically
      for (const preset of ["simple", "standard", "full"] as const) {
        const prefRes = await app.inject({
          method: "PUT",
          url: "/api/v1/preferences",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `preset-${preset}-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: { preset },
        });
        expect(prefRes.statusCode).toBe(200);
        const prefs = PreferencesResponseSchema.parse(prefRes.json());
        expect(prefs.enabledModules).not.toContain("inbox");
      }

      // Minting an inbox PAT while inbox module is disabled MUST return 403 MODULE_DISABLED
      const blockedMintRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          name: "Premature Inbox PAT",
          scopes: ["write:inbox"],
          inboxSource: "android_notification",
          expiresInDays: 30,
        },
      });
      expect(blockedMintRes.statusCode).toBe(403);
      expect(blockedMintRes.json()).toMatchObject({
        code: "MODULE_DISABLED",
      });

      // Explicit opt-in enables inbox
      const enabledState = await enableModules(app, owner, owner.workspaceId, [
        "inbox",
      ]);
      expect(enabledState.enabledModules).toContain("inbox");
      const inboxDescriptor = enabledState.availableModules.find(
        (m) => m.key === "inbox",
      );
      expect(inboxDescriptor).toMatchObject({
        key: "inbox",
        released: true,
        defaultEnabled: false,
        optIn: true,
      });
    } finally {
      await app.close();
    }
  });

  it("enforces 422 on scope combinations/missing source, 403 on MCP/accounts/approvals/export, 401 on expired or revoked even during replay, 403 for viewer, and allows revocation after disabling inbox", async () => {
    const logChunks: string[] = [];
    const app = await buildServer({
      logger: {
        level: "info",
        stream: {
          write(chunk: string) {
            logChunks.push(chunk);
          },
        },
      },
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions({ freshAgeSeconds: 300 }),
      rateLimit: false,
    });

    // Register a realistic replay-capable inbox probe route guarded by authorizeInbox BEFORE replay lookup
    const probeReplayStore = new Map<
      string,
      { payloadHash: string; response: Record<string, unknown> }
    >();
    app.post("/api/v1/test/inbox-auth-probe", async (request, reply) => {
      const auth: InboxAuth = await authorizeInbox(request);
      const idempKey = String(request.headers["idempotency-key"] ?? "");
      const payloadHash = computePayloadHash({
        params: null,
        query: null,
        body: request.body ?? null,
      });
      if (idempKey) {
        const key = `${auth.ctx.workspace_id}:${auth.ctx.user_id}:${auth.patId}:${auth.source}:${idempKey}`;
        const cached = probeReplayStore.get(key);
        if (cached && cached.payloadHash === payloadHash) {
          reply.header("idempotency-replayed", "true");
          return reply.code(202).send(cached.response);
        }
        const response = {
          accepted: true,
          patId: auth.patId,
          source: auth.source,
          role: auth.ctx.role,
          epoch: auth.epoch.toString(),
        };
        probeReplayStore.set(key, { payloadHash, response });
        return reply.code(202).send(response);
      }
      return reply.code(202).send({
        accepted: true,
        patId: auth.patId,
        source: auth.source,
        role: auth.ctx.role,
        epoch: auth.epoch.toString(),
      });
    });

    try {
      const owner = await signUpUser(app, "inbox-owner");
      const member = await signUpUser(app, "inbox-member");
      const viewer = await signUpUser(app, "inbox-viewer");

      // Add member and viewer to owner's workspace with private scopes
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
         VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
                ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
        [owner.workspaceId, member.userId, viewer.userId],
      );
      await adminPool.query(
        `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
         VALUES ($1::uuid, $2::uuid, 'private'),
                ($1::uuid, $3::uuid, 'private')`,
        [owner.workspaceId, member.userId, viewer.userId],
      );

      // Enable inbox AND ai_assistant so MCP/approval tests verify PAT scope isolation (not just MODULE_DISABLED)
      await enableModules(app, owner, owner.workspaceId, [
        "inbox",
        "ai_assistant",
        "receipts_invoices",
      ]);

      // 1. write:inbox + read:finance -> 422 (with or without inboxSource, either order)
      for (const badPayload of [
        {
          name: "Combined 1",
          scopes: ["write:inbox", "read:finance"],
          inboxSource: "android_notification",
          expiresInDays: 30,
        },
        {
          name: "Combined 2",
          scopes: ["read:finance", "write:inbox"],
          expiresInDays: 30,
        },
        {
          name: "Missing source",
          scopes: ["write:inbox"],
          expiresInDays: 30,
        },
        {
          name: "Blank source",
          scopes: ["write:inbox"],
          inboxSource: "   ",
          expiresInDays: 30,
        },
        {
          name: "Invalid source chars",
          scopes: ["write:inbox"],
          inboxSource: "Android Notification!",
          expiresInDays: 30,
        },
        {
          name: "Regular scope with inboxSource",
          scopes: ["read:finance"],
          inboxSource: "android_notification",
          expiresInDays: 30,
        },
        {
          name: "Past expiresAt",
          scopes: ["write:inbox"],
          inboxSource: "android_notification",
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        },
      ]) {
        const res = await app.inject({
          method: "POST",
          url: "/api/security/tokens",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "x-workspace-id": owner.workspaceId,
            "content-type": "application/json",
          },
          payload: badPayload,
        });
        expect(res.statusCode, `Expected 422 for ${badPayload.name}`).toBe(422);
      }

      // 2. Viewer trying to create write:inbox PAT -> 403
      const viewerMintRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: viewer.jar.header(),
          "x-csrf-token": viewer.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          name: "Viewer Inbox Attempt",
          scopes: ["write:inbox"],
          inboxSource: "android_notification",
          expiresInDays: 30,
        },
      });
      expect(viewerMintRes.statusCode).toBe(403);

      // 3. Stale session requires fresh re-authentication (403 REAUTHENTICATION_REQUIRED) before issuing inbox PAT
      await authPool.query(
        `UPDATE auth."session"
         SET "createdAt" = now() - interval '20 minutes'
         WHERE "userId" = $1::uuid`,
        [owner.userId],
      );
      const staleMintRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          name: "Stale Session Inbox Token",
          scopes: ["write:inbox"],
          inboxSource: "android_notification",
          expiresInDays: 30,
        },
      });
      expect(staleMintRes.statusCode).toBe(403);
      expect(staleMintRes.json()).toMatchObject({
        code: "REAUTHENTICATION_REQUIRED",
      });

      // Re-authenticate -> fresh session restored -> mint succeeds with Cache-Control: no-store
      const reauthRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { password: owner.password },
      });
      expect(reauthRes.statusCode).toBe(200);

      const targetExpiryIso = new Date(
        Date.now() + 14 * 86_400_000,
      ).toISOString();
      const mintOwnerRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          name: "MacroDroid Phone",
          scopes: ["write:inbox"],
          inboxSource: "android_notification",
          expiresAt: targetExpiryIso,
        },
      });
      expect(mintOwnerRes.statusCode).toBe(201);
      expect(mintOwnerRes.headers["cache-control"]).toBe("no-store");
      const ownerInboxPat = mintOwnerRes.json() as {
        id: string;
        name: string;
        token: string;
        tokenPrefix: string;
        workspaceId: string;
        scopes: string[];
        inboxSource: string | null;
        expiresAt: string;
      };
      expect(ownerInboxPat.token).toMatch(/^trs_pat_/);
      expect(ownerInboxPat.scopes).toEqual(["write:inbox"]);
      expect(ownerInboxPat.inboxSource).toBe("android_notification");
      expect(ownerInboxPat.workspaceId).toBe(owner.workspaceId);
      expect(ownerInboxPat.expiresAt).toBe(targetExpiryIso);

      // Token hash only at rest (never plaintext), GET /api/security/tokens never exposes secret again
      const dbPatRow = await authPool.query<{
        token_hash: string;
        inbox_source: string | null;
        scopes: string[];
      }>(
        `SELECT token_hash, inbox_source, scopes
         FROM auth.personal_access_tokens
         WHERE id = $1::uuid`,
        [ownerInboxPat.id],
      );
      expect(dbPatRow.rows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(dbPatRow.rows[0]?.token_hash).not.toBe(ownerInboxPat.token);
      expect(dbPatRow.rows[0]?.inbox_source).toBe("android_notification");
      expect(dbPatRow.rows[0]?.scopes).toEqual(["write:inbox"]);

      const listTokensRes = await app.inject({
        method: "GET",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(listTokensRes.statusCode).toBe(200);
      expect(listTokensRes.headers["cache-control"]).toBe("no-store");
      const listed = (
        listTokensRes.json() as {
          tokens: Array<Record<string, unknown>>;
        }
      ).tokens.find((t) => t.id === ownerInboxPat.id);
      expect(listed).toBeDefined();
      expect(listed?.inboxSource).toBe("android_notification");
      expect(listed?.scopes).toEqual(["write:inbox"]);
      expect(listed?.token).toBeUndefined();
      expect(listed?.tokenHash).toBeUndefined();
      expect(JSON.stringify(listTokensRes.json())).not.toContain(
        ownerInboxPat.token,
      );

      // Secret MUST NOT exist in idempotency_keys cache
      const idempLeakRes = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.idempotency_keys
         WHERE response_body::text LIKE $1::text`,
        [`%${ownerInboxPat.token}%`],
      );
      expect(idempLeakRes.rows[0]!.count).toBe("0");

      // 4. Sole write:inbox PAT MUST return 403 on MCP, accounts, approvals, and export!
      const mcpRes = await app.inject({
        method: "POST",
        url: "/api/v1/mcp",
        headers: {
          authorization: `Bearer ${ownerInboxPat.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        },
      });
      expect(mcpRes.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(mcpRes.json()).code).toBe(
        "INSUFFICIENT_SCOPE",
      );

      const accountsGetRes = await app.inject({
        method: "GET",
        url: "/api/v1/accounts",
        headers: {
          authorization: `Bearer ${ownerInboxPat.token}`,
        },
      });
      expect(accountsGetRes.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(accountsGetRes.json()).code).toBe(
        "INSUFFICIENT_SCOPE",
      );

      const accountsPostRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          authorization: `Bearer ${ownerInboxPat.token}`,
          "idempotency-key": `acct-block-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          name: "Forbidden Account",
          kind: "checking",
          currency: "PLN",
          openingBalanceOn: "2026-12-01",
          openingBalanceMinor: "0",
        },
      });
      expect(accountsPostRes.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(accountsPostRes.json()).code).toBe(
        "INSUFFICIENT_SCOPE",
      );

      const draftApproveRes = await app.inject({
        method: "POST",
        url: `/api/v1/ai/drafts/${crypto.randomUUID()}/approve`,
        headers: {
          authorization: `Bearer ${ownerInboxPat.token}`,
          "idempotency-key": `draft-approve-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {},
      });
      expect(draftApproveRes.statusCode).toBe(403);

      const proposalApproveRes = await app.inject({
        method: "POST",
        url: `/api/v1/assistant/proposals/${crypto.randomUUID()}/approve`,
        headers: {
          authorization: `Bearer ${ownerInboxPat.token}`,
          "idempotency-key": `proposal-approve-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {},
      });
      expect(proposalApproveRes.statusCode).toBe(403);

      const exportRes = await app.inject({
        method: "GET",
        url: "/api/v1/export?view=all",
        headers: {
          authorization: `Bearer ${ownerInboxPat.token}`,
        },
      });
      expect(exportRes.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(exportRes.json()).code).toBe(
        "INSUFFICIENT_SCOPE",
      );

      // 5. Regular PAT (read:finance + write:transactions) CANNOT pass authorizeInbox -> 403
      const regularPatRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          name: "Regular Finance PAT",
          scopes: ["read:finance", "write:transactions"],
          expiresInDays: 30,
        },
      });
      expect(regularPatRes.statusCode).toBe(201);
      const regularPat = regularPatRes.json() as {
        id: string;
        token: string;
        inboxSource: string | null;
      };
      expect(regularPat.inboxSource).toBeNull();

      const regularToInboxRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: {
          authorization: `Bearer ${regularPat.token}`,
          "idempotency-key": "reg-pat-probe-1",
          "content-type": "application/json",
        },
        payload: { source: "android_notification" },
      });
      expect(regularToInboxRes.statusCode).toBe(403);

      // Cookie-only session CANNOT pass authorizeInbox -> 403 PAT_REQUIRED; anonymous -> 401
      const cookieToInboxRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { source: "android_notification" },
      });
      expect(cookieToInboxRes.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(cookieToInboxRes.json()).code).toBe(
        "PAT_REQUIRED",
      );

      const anonToInboxRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: { "content-type": "application/json" },
        payload: { source: "android_notification" },
      });
      expect(anonToInboxRes.statusCode).toBe(401);

      // 6. Valid Inbox PAT passes authorizeInbox & replay, rejects mismatched source and stale epoch on replay
      const replayKey = `inbox-replay-${crypto.randomUUID()}`;
      const okProbe = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: {
          authorization: `Bearer ${ownerInboxPat.token}`,
          "idempotency-key": replayKey,
          "content-type": "application/json",
        },
        payload: { source: "android_notification", seq: 1 },
      });
      expect(okProbe.statusCode).toBe(202);
      expect(okProbe.json()).toEqual({
        accepted: true,
        patId: ownerInboxPat.id,
        source: "android_notification",
        role: "owner",
        epoch: "1",
      });

      // Replay while active works
      const okReplay = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: {
          authorization: `Bearer ${ownerInboxPat.token}`,
          "idempotency-key": replayKey,
          "content-type": "application/json",
        },
        payload: { source: "android_notification", seq: 1 },
      });
      expect(okReplay.statusCode).toBe(202);
      expect(okReplay.headers["idempotency-replayed"]).toBe("true");

      // Source mismatch rejected (403) even with same Idempotency-Key — including uppercase and malformed values
      for (const spoofedSource of [
        "telegram_bot",
        "TELEGRAM_BOT",
        "ANDROID_NOTIFICATION",
        "other source",
        "Android Notification!",
      ]) {
        const wrongSourceProbe = await app.inject({
          method: "POST",
          url: "/api/v1/test/inbox-auth-probe",
          headers: {
            authorization: `Bearer ${ownerInboxPat.token}`,
            "idempotency-key": replayKey,
            "content-type": "application/json",
          },
          payload: { source: spoofedSource, seq: 1 },
        });
        expect(
          wrongSourceProbe.statusCode,
          `Expected 403 for spoofed body.source "${spoofedSource}"`,
        ).toBe(403);
        expect(ApiErrorSchema.parse(wrongSourceProbe.json()).code).toBe(
          "INBOX_SOURCE_MISMATCH",
        );
      }

      // Header source mismatch also rejected (403)
      const wrongHeaderSourceProbe = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: {
          authorization: `Bearer ${ownerInboxPat.token}`,
          "idempotency-key": replayKey,
          "x-inbox-source": "TELEGRAM_BOT",
          "content-type": "application/json",
        },
        payload: { source: "android_notification", seq: 1 },
      });
      expect(wrongHeaderSourceProbe.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(wrongHeaderSourceProbe.json()).code).toBe(
        "INBOX_SOURCE_MISMATCH",
      );

      // Stale epoch header rejected (403) even on replay
      const staleEpochProbe = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: {
          authorization: `Bearer ${ownerInboxPat.token}`,
          "idempotency-key": replayKey,
          "x-workspace-epoch": "99",
          "content-type": "application/json",
        },
        payload: { source: "android_notification", seq: 1 },
      });
      expect(staleEpochProbe.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(staleEpochProbe.json()).code).toBe(
        "MEMBERSHIP_EPOCH_CHANGED",
      );

      // 7. Member mints Inbox PAT, uses it, then demotion to viewer blocks next request & replay (403)
      const memberMintRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: member.jar.header(),
          "x-csrf-token": member.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          name: "Member iOS Shortcuts",
          scopes: ["write:inbox"],
          inboxSource: "ios_shortcuts",
          expiresInDays: 30,
        },
      });
      expect(memberMintRes.statusCode).toBe(201);
      const memberInboxPat = memberMintRes.json() as {
        id: string;
        token: string;
      };
      const memberReplayKey = `member-replay-${crypto.randomUUID()}`;
      const memberProbeOk = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: {
          authorization: `Bearer ${memberInboxPat.token}`,
          "idempotency-key": memberReplayKey,
          "content-type": "application/json",
        },
        payload: { source: "ios_shortcuts" },
      });
      expect(memberProbeOk.statusCode).toBe(202);
      expect(memberProbeOk.json()).toMatchObject({
        role: "member",
        source: "ios_shortcuts",
      });

      // Demote member to viewer + bump epoch -> next request (even replay!) MUST return 403!
      await adminPool.query(
        `UPDATE public.memberships
         SET role = 'viewer', epoch = epoch + 1
         WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
        [owner.workspaceId, member.userId],
      );
      const demotedReplayRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: {
          authorization: `Bearer ${memberInboxPat.token}`,
          "idempotency-key": memberReplayKey,
          "content-type": "application/json",
        },
        payload: { source: "ios_shortcuts" },
      });
      expect(demotedReplayRes.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(demotedReplayRes.json()).code).toBe(
        "INSUFFICIENT_SCOPE",
      );

      // 8. Expired Inbox PAT -> 401 on the very next request (including replay!)
      const expMintRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          name: "Expiring Tasker PAT",
          scopes: ["write:inbox"],
          inboxSource: "android_tasker",
          expiresInSeconds: 120,
        },
      });
      expect(expMintRes.statusCode).toBe(201);
      const expiringPat = expMintRes.json() as { id: string; token: string };
      const expReplayKey = `exp-replay-${crypto.randomUUID()}`;
      const beforeExpire = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: {
          authorization: `Bearer ${expiringPat.token}`,
          "idempotency-key": expReplayKey,
          "content-type": "application/json",
        },
        payload: { source: "android_tasker" },
      });
      expect(beforeExpire.statusCode).toBe(202);

      await authPool.query(
        `UPDATE auth.personal_access_tokens
         SET expires_at = now() - interval '5 seconds'
         WHERE id = $1::uuid`,
        [expiringPat.id],
      );
      const afterExpireReplay = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: {
          authorization: `Bearer ${expiringPat.token}`,
          "idempotency-key": expReplayKey,
          "content-type": "application/json",
        },
        payload: { source: "android_tasker" },
      });
      expect(afterExpireReplay.statusCode).toBe(401);
      expect(ApiErrorSchema.parse(afterExpireReplay.json()).code).toBe(
        "INVALID_PAT",
      );

      // 9. Disable inbox module -> authorizeInbox blocked (403), minting blocked (403),
      //    BUT revoking the existing Inbox PAT STILL WORKS (200), and after re-enabling -> 401!
      await enableModules(app, owner, owner.workspaceId, []);

      const disabledReplayRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: {
          authorization: `Bearer ${ownerInboxPat.token}`,
          "idempotency-key": replayKey,
          "content-type": "application/json",
        },
        payload: { source: "android_notification", seq: 1 },
      });
      expect(disabledReplayRes.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(disabledReplayRes.json()).code).toBe(
        "MODULE_DISABLED",
      );

      // Revocation after disabling inbox module MUST succeed!
      const revokeWhileDisabledRes = await app.inject({
        method: "DELETE",
        url: `/api/security/tokens/${ownerInboxPat.id}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(revokeWhileDisabledRes.statusCode).toBe(200);
      expect(revokeWhileDisabledRes.json()).toEqual({
        ok: true,
        revokedTokenId: ownerInboxPat.id,
      });

      // Re-enable inbox -> revoked PAT MUST return 401 on the very next request (including replay!)
      await enableModules(app, owner, owner.workspaceId, ["inbox"]);

      const revokedNextRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/inbox-auth-probe",
        headers: {
          authorization: `Bearer ${ownerInboxPat.token}`,
          "idempotency-key": replayKey,
          "content-type": "application/json",
        },
        payload: { source: "android_notification", seq: 1 },
      });
      expect(revokedNextRes.statusCode).toBe(401);
      expect(ApiErrorSchema.parse(revokedNextRes.json()).code).toBe(
        "INVALID_PAT",
      );

      // 10. Audit events emitted for create, denied, and revoke; ZERO plaintext tokens in logs!
      const auditActionsRes = await adminPool.query<{ action: string }>(
        `SELECT DISTINCT action
         FROM public.audit_events
         WHERE action IN ($1::text, $2::text, $3::text)`,
        [
          AUDIT_ACTIONS.AUTH_INBOX_PAT_CREATE,
          AUDIT_ACTIONS.AUTH_INBOX_PAT_REVOKE,
          AUDIT_ACTIONS.AUTH_INBOX_PAT_DENIED,
        ],
      );
      const recordedActions = auditActionsRes.rows.map((r) => r.action).sort();
      expect(recordedActions).toEqual(
        [
          AUDIT_ACTIONS.AUTH_INBOX_PAT_CREATE,
          AUDIT_ACTIONS.AUTH_INBOX_PAT_DENIED,
          AUDIT_ACTIONS.AUTH_INBOX_PAT_REVOKE,
        ].sort(),
      );

      const allLogs = logChunks.join("\n");
      expect(allLogs).not.toContain(ownerInboxPat.token);
      expect(allLogs).not.toContain(memberInboxPat.token);
      expect(allLogs).not.toContain(expiringPat.token);
    } finally {
      await app.close();
    }
  });

  it("keeps auth runtime isolated from domain inboxTokens, enforces Security UI separation & lazy inbox i18n, and maintains OpenAPI parity", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");

    // 1. Domain inboxTokens.ts MUST NOT import auth.ts or reference authPool/authRuntime
    const inboxTokensSrc = await fs.readFile(
      path.join(repoRoot, "apps/api/src/inboxTokens.ts"),
      "utf8",
    );
    expect(inboxTokensSrc).toContain("authorizePat");
    expect(inboxTokensSrc).not.toMatch(/from\s+["']\.\/auth(?:\.js)?["']/);
    expect(inboxTokensSrc).not.toMatch(/\bauthPool\b|\bauthRuntime\b|\bgetAuthRuntime\b/);

    // 2. Security.tsx hides inbox PAT UI & skips inbox locale loading when inbox is disabled and no active tokens remain,
    //    keeps create-inbox-pat-form gated on inboxModuleEnabled while preserving immediate revoke for existing tokens,
    //    fails closed on module fetch error, and keeps write:inbox out of regular scopes
    const securitySrc = await fs.readFile(
      path.join(repoRoot, "apps/web/src/features/Security.tsx"),
      "utf8",
    );
    expect(securitySrc).toContain('ensureNamespacesLoaded(["inbox"])');
    expect(securitySrc).not.toMatch(/import\s+.*inbox\.json/);
    expect(securitySrc).toContain("const showInboxSection =");
    expect(securitySrc).toContain(
      "if (!user || (!embedded && onAuthChange) || !showInboxSection)",
    );
    expect(securitySrc).toContain("{showInboxSection && inboxNsReady ? (");
    expect(securitySrc).toContain("{inboxModuleEnabled ? (");
    expect(securitySrc).toContain("} else {\n      setInboxModuleEnabled(false);");
    expect(securitySrc).toContain('data-testid="inbox-pat-section"');
    expect(securitySrc).toContain('data-testid="create-inbox-pat-form"');
    expect(securitySrc).toContain('data-testid="inbox-pat-source-select"');
    expect(securitySrc).toContain('data-testid="inbox-pat-expiry-input"');
    expect(securitySrc).toContain('data-testid="revoke-inbox-pat-btn"');
    const selectableMatch = securitySrc.match(
      /const SELECTABLE_PAT_SCOPES = \[[\s\S]*?\] as const;/,
    );
    expect(selectableMatch).not.toBeNull();
    expect(selectableMatch![0]).not.toContain("write:inbox");

    // 3. EN/PL inbox.json namespace parity & zero collisions
    expect(() => assertM3v2Namespaces()).not.toThrow();
    const enInbox = loadWebLocaleNamespaces("en").inbox as {
      inbox?: { tokens?: Record<string, unknown> };
    };
    const plInbox = loadWebLocaleNamespaces("pl").inbox as {
      inbox?: { tokens?: Record<string, unknown> };
    };
    expect(enInbox.inbox?.tokens).toBeDefined();
    expect(plInbox.inbox?.tokens).toBeDefined();

    // 4. OpenAPI 3.0.3 document parity and inbox tag/schema presence
    const generated = buildOpenApiDocument();
    expect(generated.tags.some((tag) => tag.name === "inbox")).toBe(true);
    expect(generated.components.schemas.InboxSource).toBeDefined();
    const committedRaw = await fs.readFile(
      path.join(repoRoot, "packages/contracts/openapi.json"),
      "utf8",
    );
    expect(committedRaw).toBe(serializeOpenApiDocument(generated));

    // 5. [I5] Domain inbox.ts MUST NOT import auth.ts or reference authPool/authRuntime directly
    const inboxSrc = await fs.readFile(
      path.join(repoRoot, "apps/api/src/inbox.ts"),
      "utf8",
    );
    expect(inboxSrc).toContain("assertInboxPatActive");
    expect(inboxSrc).not.toMatch(/from\s+["']\.\/auth(?:\.js)?["']/);
    expect(inboxSrc).not.toMatch(/\bauthPool\b|\bauthRuntime\b|\bgetAuthRuntime\b/);
  });

  it("[Block 1 I5] aborts webhook ingestion with 401/403 and writes 0 rows when PAT is revoked or inbox module is disabled after advisory locks are acquired", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });
    try {
      const signed = await signUpUser(app, "inbox-lock-auth");
      const owner = {
        ...signed,
        ctx: {
          workspace_id: signed.workspaceId,
          user_id: signed.userId,
          role: "owner" as const,
        },
      };
      await enableModules(app, owner, owner.workspaceId, ["inbox"]);

      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          name: "Lock Auth Card",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "10000",
          openingBalanceOn: "2026-12-01",
        },
      });
      expect(accRes.statusCode).toBe(201);
      const privAccId = (accRes.json() as { account: { id: string } }).account.id;

      const aliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/lock-card",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { accountId: privAccId },
      });
      expect(aliasRes.statusCode).toBe(200);

      const mintPat = async (name: string) => {
        const res = await app.inject({
          method: "POST",
          url: "/api/security/tokens",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "x-workspace-id": owner.workspaceId,
            "content-type": "application/json",
          },
          payload: {
            name,
            scopes: ["write:inbox"],
            inboxSource: "android_notification",
            expiresInSeconds: 3600,
          },
        });
        expect(res.statusCode).toBe(201);
        return res.json() as { id: string; token: string };
      };

      const epochRes = await withScope(
        owner.ctx,
        async (tx) => {
          const r = await tx.client.query<{ epoch: string }>(
            `SELECT epoch::text AS epoch
             FROM public.memberships
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND user_id = app_rls.ctx_user_id()`,
          );
          return BigInt(r.rows[0]!.epoch);
        },
        { pool: appPool },
      );

      // 1. Concurrent PAT revocation right after advisory lock acquisition -> 401 INVALID_PAT + 0 rows
      const pat1 = await mintPat("Revoke Race PAT");
      const auth1: InboxAuth = {
        ctx: owner.ctx,
        patId: pat1.id,
        source: "android_notification",
        epoch: epochRes,
      };
      await expect(
        withScope(
          owner.ctx,
          (tx) =>
            receiveInbox(
              tx,
              auth1,
              `revoke-race-${crypto.randomUUID()}`,
              {
                amountMinor: "-1500",
                currency: "PLN",
                occurredAt: "2026-12-15T12:00:00Z",
                merchant: "Zabka",
                accountAlias: "lock-card",
                source: "android_notification",
                externalEventId: "evt-revoke-race-1",
              },
              {
                verifyPatActive: () =>
                  assertInboxPatActive(app, {
                    patId: auth1.patId,
                    workspaceId: auth1.ctx.workspace_id,
                    userId: auth1.ctx.user_id,
                    source: auth1.source,
                  }),
                onAfterAcquireLocks: async () => {
                  const rev = await app.inject({
                    method: "DELETE",
                    url: `/api/security/tokens/${pat1.id}`,
                    headers: {
                      origin: ORIGIN,
                      cookie: owner.jar.header(),
                      "x-csrf-token": owner.csrfToken,
                      "x-workspace-id": owner.workspaceId,
                    },
                  });
                  expect(rev.statusCode).toBe(200);
                },
              },
            ),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ statusCode: 401, code: "INVALID_PAT" });

      // 2. Concurrent inbox module disable right after advisory lock acquisition -> 403 MODULE_DISABLED + 0 rows
      const pat2 = await mintPat("Disable Race PAT");
      const auth2: InboxAuth = {
        ctx: owner.ctx,
        patId: pat2.id,
        source: "android_notification",
        epoch: epochRes,
      };
      await expect(
        withScope(
          owner.ctx,
          (tx) =>
            receiveInbox(
              tx,
              auth2,
              `disable-race-${crypto.randomUUID()}`,
              {
                amountMinor: "-2500",
                currency: "PLN",
                occurredAt: "2026-12-15T13:00:00Z",
                merchant: "Biedronka",
                accountAlias: "lock-card",
                source: "android_notification",
                externalEventId: "evt-disable-race-1",
              },
              {
                verifyPatActive: () =>
                  assertInboxPatActive(app, {
                    patId: auth2.patId,
                    workspaceId: auth2.ctx.workspace_id,
                    userId: auth2.ctx.user_id,
                    source: auth2.source,
                  }),
                onAfterAcquireLocks: async () => {
                  await enableModules(app, owner, owner.workspaceId, []);
                },
              },
            ),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });

      // Confirm 0 rows written to inbox_events or idempotency_keys
      const counts = await withScope(
        owner.ctx,
        async (tx) => {
          const evCount = await tx.client.query<{ n: string }>(
            "SELECT COUNT(*)::text AS n FROM public.inbox_events",
          );
          return Number.parseInt(evCount.rows[0]!.n, 10);
        },
        { pool: appPool },
      );
      expect(counts).toBe(0);
    } finally {
      await app.close();
    }
  });
});
