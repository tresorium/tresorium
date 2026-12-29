import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import { EXPORTABLE_TABLES } from "../../apps/api/src/export.js";
import { type InboxInput, receiveInbox } from "../../apps/api/src/inbox.js";
import type { InboxAuth } from "../../apps/api/src/inboxTokens.js";
import { RESTORE_SECTIONS } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  ApiErrorSchema,
  buildOpenApiDocument,
  detectInboxForbiddenContent,
  InboxEventAcceptedResponseSchema,
  InboxEventInputSchema,
  ModulesStateResponseSchema,
  serializeOpenApiDocument,
} from "../../packages/contracts/src/index.js";
import {
  detectCardSecretInText,
  maskCardSecretsInImportedText,
} from "../../packages/core/src/index.js";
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

describe("M3v2-19 · Accept minimal inbox event, aliases & recipes", () => {
  const ORIGIN = "http://localhost:3499";
  const RP_ID = "localhost";
  const DISTINCT_BALANCE_MINOR = "987654321";
  const DISTINCT_ACCOUNT_NAME = "SecretPersonalVaultChecking8812";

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
    expect(appliedVersions).toContain(41);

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
    const password = `Tr3s0rium!M3v219-${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "user-agent": `TresoriumInboxTest/${label}`,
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

  async function createAccount(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string },
    workspaceId: string,
    payload: {
      name: string;
      visibility: "private" | "shared";
      currency?: string;
      openingBalanceMinor?: string;
    },
  ): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `acct-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: payload.name,
        kind: "checking",
        currency: payload.currency ?? "PLN",
        visibility: payload.visibility,
        openingBalanceOn: "2026-12-01",
        openingBalanceMinor: payload.openingBalanceMinor ?? "0",
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { account: { id: string } }).account.id;
  }

  async function mintInboxPat(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string },
    workspaceId: string,
    source: string,
    name = `Inbox ${source}`,
  ): Promise<{ id: string; token: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name,
        scopes: ["write:inbox"],
        inboxSource: source,
        expiresInDays: 30,
      },
    });
    expect(res.statusCode).toBe(201);
    const json = res.json() as { id: string; token: string };
    return { id: json.id, token: json.token };
  }

  it("accepts minimal event with 202 {accepted:true}, enforces idempotency/30d TTL/externalId conflict, rejects missing key/oversize/secrets/URL/OTP/attachments/foreign IDs/extra fields, hides alias existence & balance", async () => {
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
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    try {
      const owner = await signUpUser(app, "inbox-owner");
      const member = await signUpUser(app, "inbox-member");
      const viewer = await signUpUser(app, "inbox-viewer");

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

      // Enable inbox module
      await enableModules(app, owner, owner.workspaceId, ["inbox"]);

      const ownerPrivateAccountId = await createAccount(
        app,
        owner,
        owner.workspaceId,
        {
          name: DISTINCT_ACCOUNT_NAME,
          visibility: "private",
          openingBalanceMinor: DISTINCT_BALANCE_MINOR,
        },
      );
      const ownerSharedAccountId = await createAccount(
        app,
        owner,
        owner.workspaceId,
        {
          name: "Shared Household Checking",
          visibility: "shared",
          openingBalanceMinor: "555555",
        },
      );
      const memberPrivateAccountId = await createAccount(
        app,
        member,
        owner.workspaceId,
        {
          name: "Member Private Card",
          visibility: "private",
          openingBalanceMinor: "111111",
        },
      );

      const ownerPat = await mintInboxPat(
        app,
        owner,
        owner.workspaceId,
        "android_notification",
        "Owner Android MacroDroid",
      );

      // Mint a regular PAT to verify alias endpoints strictly reject ALL PATs (session-only)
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
          name: "Regular Accounts PAT",
          scopes: ["read:accounts", "write:accounts"],
          expiresInDays: 30,
        },
      });
      expect(regularPatRes.statusCode).toBe(201);
      const regularPat = (regularPatRes.json() as { token: string }).token;

      // 1. Alias management MUST be session-only (rejects both inbox PAT & regular PAT, rejects missing CSRF, rejects viewer, rejects shared/foreign account)
      const patAliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/personal-card",
        headers: {
          authorization: `Bearer ${ownerPat.token}`,
          "idempotency-key": `alias-pat-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: ownerPrivateAccountId },
      });
      expect(patAliasRes.statusCode).toBe(403);

      const regPatAliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/personal-card",
        headers: {
          authorization: `Bearer ${regularPat}`,
          "idempotency-key": `alias-regpat-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: ownerPrivateAccountId },
      });
      expect(regPatAliasRes.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(regPatAliasRes.json()).code).toBe(
        "SESSION_REQUIRED",
      );

      const noCsrfAliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/personal-card",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `alias-nocsrf-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: ownerPrivateAccountId },
      });
      expect(noCsrfAliasRes.statusCode).toBe(403);

      const viewerAliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/viewer-card",
        headers: {
          origin: ORIGIN,
          cookie: viewer.jar.header(),
          "x-csrf-token": viewer.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `alias-viewer-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: ownerPrivateAccountId },
      });
      expect(viewerAliasRes.statusCode).toBe(403);

      // Shared account MUST be rejected as alias target
      const sharedAliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/shared-card",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `alias-shared-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: ownerSharedAccountId },
      });
      expect(sharedAliasRes.statusCode).toBe(422);

      // Another user's private account MUST be rejected as alias target
      const foreignPrivAliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/foreign-card",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `alias-foreign-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: memberPrivateAccountId },
      });
      expect(foreignPrivAliasRes.statusCode).toBe(422);

      // Valid session-only alias creation for owner and member
      const ownerAliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/personal-card",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `alias-ok-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: ownerPrivateAccountId },
      });
      expect(ownerAliasRes.statusCode).toBe(200);
      expect(ownerAliasRes.json()).toMatchObject({
        alias: {
          alias: "personal-card",
          accountId: ownerPrivateAccountId,
        },
      });

      const memberAliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/member-secret-card",
        headers: {
          origin: ORIGIN,
          cookie: member.jar.header(),
          "x-csrf-token": member.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `alias-member-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: memberPrivateAccountId },
      });
      expect(memberAliasRes.statusCode).toBe(200);

      // GET /api/v1/inbox/aliases returns ONLY caller's own private aliases (never member's)
      const ownerAliasesListRes = await app.inject({
        method: "GET",
        url: "/api/v1/inbox/aliases",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(ownerAliasesListRes.statusCode).toBe(200);
      const listedAliases = (
        ownerAliasesListRes.json() as { aliases: Array<{ alias: string }> }
      ).aliases.map((a) => a.alias);
      expect(listedAliases).toEqual(["personal-card"]);

      // Unused alias can be created and deleted cleanly with 204
      const tempAliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/temp-card",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `alias-temp-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: ownerPrivateAccountId },
      });
      expect(tempAliasRes.statusCode).toBe(200);
      const deleteTempAliasRes = await app.inject({
        method: "DELETE",
        url: "/api/v1/inbox/aliases/temp-card",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `alias-temp-del-${crypto.randomUUID()}`,
        },
      });
      expect(deleteTempAliasRes.statusCode).toBe(204);

      // 2. Canonical happy path from brief:
      //    '-4299',PLN,2026-12-15T12:34:00Z,Biedronka,personal-card,android_notification,local-event-42 -> 202 ONLY { accepted: true }
      const canonicalPayload: InboxInput = {
        amountMinor: "-4299",
        currency: "PLN",
        occurredAt: "2026-12-15T12:34:00Z",
        merchant: "Biedronka",
        accountAlias: "personal-card",
        source: "android_notification",
        externalEventId: "local-event-42",
      };
      const firstKey = "inbox-key-42";

      const acceptRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${ownerPat.token}`,
          "idempotency-key": firstKey,
          "content-type": "application/json",
        },
        payload: canonicalPayload,
      });
      expect(acceptRes.statusCode).toBe(202);
      const acceptJson = acceptRes.json() as Record<string, unknown>;
      expect(InboxEventAcceptedResponseSchema.parse(acceptJson)).toEqual({
        accepted: true,
      });
      expect(Object.keys(acceptJson)).toEqual(["accepted"]);

      // Verify exactly 1 pending private row & 30-day idempotency TTL bound to PAT + source
      const eventsAfterFirst = await adminPool.query<{
        id: string;
        visibility: string;
        owner_user_id: string;
        amount_minor: string;
        currency: string;
        merchant: string;
        source: string;
        external_event_id: string;
        state: string;
      }>(
        `SELECT id, visibility, owner_user_id, amount_minor::text AS amount_minor,
                currency, merchant, source, external_event_id, state
         FROM public.inbox_events
         WHERE workspace_id = $1::uuid`,
        [owner.workspaceId],
      );
      expect(eventsAfterFirst.rows).toHaveLength(1);
      expect(eventsAfterFirst.rows[0]).toMatchObject({
        visibility: "private",
        owner_user_id: owner.userId,
        amount_minor: "-4299",
        currency: "PLN",
        merchant: "Biedronka",
        source: "android_notification",
        external_event_id: "local-event-42",
        state: "pending",
      });

      const idempRow = await adminPool.query<{
        operation: string;
        ttl_days: number;
      }>(
        `SELECT operation,
                EXTRACT(EPOCH FROM (expires_at - created_at)) / 86400.0 AS ttl_days
         FROM public.idempotency_keys
         WHERE workspace_id = $1::uuid
           AND actor_user_id = $2::uuid
           AND idempotency_key = $3::text`,
        [owner.workspaceId, owner.userId, firstKey],
      );
      expect(idempRow.rows).toHaveLength(1);
      expect(idempRow.rows[0]!.operation).toBe(
        `inbox:${ownerPat.id}:android_notification`,
      );
      expect(Number(idempRow.rows[0]!.ttl_days)).toBeGreaterThan(29);
      expect(Number(idempRow.rows[0]!.ttl_days)).toBeLessThanOrEqual(31);

      // 3. Replay with identical Idempotency-Key & payload -> 202 ONLY { accepted: true }, still 1 pending row
      const replayRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${ownerPat.token}`,
          "idempotency-key": firstKey,
          "content-type": "application/json",
        },
        payload: canonicalPayload,
      });
      expect(replayRes.statusCode).toBe(202);
      expect(replayRes.json()).toEqual({ accepted: true });
      expect(Object.keys(replayRes.json() as Record<string, unknown>)).toEqual([
        "accepted",
      ]);

      const countAfterReplay = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.inbox_events
         WHERE workspace_id = $1::uuid AND state = 'pending'`,
        [owner.workspaceId],
      );
      expect(countAfterReplay.rows[0]!.count).toBe("1");

      // 4. Same Idempotency-Key with changed content -> 409
      const idempConflictRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${ownerPat.token}`,
          "idempotency-key": firstKey,
          "content-type": "application/json",
        },
        payload: {
          ...canonicalPayload,
          amountMinor: "-4300",
        },
      });
      expect(idempConflictRes.statusCode).toBe(409);

      // 5. Different Idempotency-Key with SAME (source, externalEventId) and changed content -> 409
      const extIdConflictRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${ownerPat.token}`,
          "idempotency-key": `inbox-key-42-changed-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          ...canonicalPayload,
          merchant: "Lidl",
        },
      });
      expect(extIdConflictRes.statusCode).toBe(409);

      // 5b. Different Idempotency-Key with SAME (source, externalEventId) and IDENTICAL content -> 202 {accepted:true}, still 1 row
      const extIdSameRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${ownerPat.token}`,
          "idempotency-key": `inbox-key-42-retry-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: canonicalPayload,
      });
      expect(extIdSameRes.statusCode).toBe(202);
      expect(extIdSameRes.json()).toEqual({ accepted: true });

      const countAfterSameExtId = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.inbox_events
         WHERE workspace_id = $1::uuid`,
        [owner.workspaceId],
      );
      expect(countAfterSameExtId.rows[0]!.count).toBe("1");

      // 5c. Two real purchases with identical amount/merchant & different externalEventId -> 2 distinct pending rows
      const secondPurchaseRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${ownerPat.token}`,
          "idempotency-key": "inbox-key-43",
          "content-type": "application/json",
        },
        payload: {
          ...canonicalPayload,
          externalEventId: "local-event-43",
        },
      });
      expect(secondPurchaseRes.statusCode).toBe(202);
      const countAfterSecondPurchase = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.inbox_events
         WHERE workspace_id = $1::uuid AND state = 'pending'`,
        [owner.workspaceId],
      );
      expect(countAfterSecondPurchase.rows[0]!.count).toBe("2");

      // 6. Missing or blank Idempotency-Key -> 400
      for (const badHeaders of [
        {
          authorization: `Bearer ${ownerPat.token}`,
          "content-type": "application/json",
        },
        {
          authorization: `Bearer ${ownerPat.token}`,
          "idempotency-key": "   ",
          "content-type": "application/json",
        },
      ]) {
        const missingKeyRes = await app.inject({
          method: "POST",
          url: "/api/v1/inbox",
          headers: badHeaders,
          payload: {
            ...canonicalPayload,
            externalEventId: `missing-key-${crypto.randomUUID()}`,
          },
        });
        expect(missingKeyRes.statusCode).toBe(400);
        expect(ApiErrorSchema.parse(missingKeyRes.json()).code).toBe(
          "IDEMPOTENCY_KEY_REQUIRED",
        );
      }

      // 7. Oversized payload (8193 B) -> 413
      const baseJson = JSON.stringify({
        ...canonicalPayload,
        externalEventId: "oversize-1",
      });
      const padNeeded = 8193 - baseJson.length;
      expect(padNeeded).toBeGreaterThan(0);
      const body8193 = `${baseJson}${" ".repeat(padNeeded)}`;
      expect(Buffer.byteLength(body8193, "utf8")).toBe(8193);

      const oversizeRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${ownerPat.token}`,
          "idempotency-key": `oversize-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: body8193,
      });
      expect(oversizeRes.statusCode).toBe(413);

      // 8. Strict 422 rejections: PAN, CVV, OTP, URL, attachment, foreign IDs, extra fields, non-canonical/zero amount, non-UTC timestamp
      const invalidPayloads: Array<{ label: string; body: Record<string, unknown> }> = [
        {
          label: "PAN in merchant",
          body: { ...canonicalPayload, merchant: "Card 4532-0151-1283-0366 Biedronka" },
        },
        {
          label: "PAN field",
          body: { ...canonicalPayload, pan: "4532015112830366" },
        },
        {
          label: "CVV in merchant",
          body: { ...canonicalPayload, merchant: "Shop CVV 739" },
        },
        {
          label: "CVV field",
          body: { ...canonicalPayload, cvv: "739" },
        },
        {
          label: "OTP English in merchant",
          body: { ...canonicalPayload, merchant: "Bank OTP 482910" },
        },
        {
          label: "OTP Polish in merchant",
          body: { ...canonicalPayload, merchant: "Kod autoryzacyjny 918273" },
        },
        {
          label: "BLIK OTP code in merchant",
          body: { ...canonicalPayload, merchant: "Kod BLIK 482 910" },
        },
        {
          label: "Reverse 6-digit OTP in merchant",
          body: { ...canonicalPayload, merchant: "482910 OTP" },
        },
        {
          label: "Reverse 6-digit BLIK in merchant",
          body: { ...canonicalPayload, merchant: "482910 BLIK" },
        },
        {
          label: "Reverse 6-digit passcode in merchant",
          body: { ...canonicalPayload, merchant: "482910 passcode" },
        },
        {
          label: "Reverse 5-digit OTP in merchant",
          body: { ...canonicalPayload, merchant: "48291 OTP" },
        },
        {
          label: "Reverse 8-digit OTP in merchant",
          body: { ...canonicalPayload, merchant: "48291012 OTP" },
        },
        {
          label: "Reverse hyphenated BLIK in merchant",
          body: { ...canonicalPayload, merchant: "482-910 BLIK" },
        },
        {
          label: "HTTPS URL in merchant",
          body: { ...canonicalPayload, merchant: "https://evil.test/receipt.pdf" },
        },
        {
          label: "HTTP URL in merchant",
          body: { ...canonicalPayload, merchant: "Receipt http://127.0.0.1/fetch" },
        },
        {
          label: "www URL in merchant",
          body: { ...canonicalPayload, merchant: "Visit www.bank.pl/confirm" },
        },
        {
          label: "Data URI attachment in merchant",
          body: {
            ...canonicalPayload,
            merchant: "data:image/png;base64,iVBORw0KGgo=",
          },
        },
        {
          label: "Base64 PDF attachment blob in merchant",
          body: {
            ...canonicalPayload,
            merchant: "JVBERi0xLjQKMSAwIG9iago8PC9UeXBlL0NhdGFsb2c+Pg==",
          },
        },
        {
          label: "Attachment extra field",
          body: { ...canonicalPayload, attachment: "base64data" },
        },
        {
          label: "Foreign accountId field",
          body: { ...canonicalPayload, accountId: ownerPrivateAccountId },
        },
        {
          label: "Foreign scopeId field",
          body: { ...canonicalPayload, scopeId: crypto.randomUUID() },
        },
        {
          label: "Foreign workspaceId field",
          body: { ...canonicalPayload, workspaceId: owner.workspaceId },
        },
        {
          label: "Foreign userId field",
          body: { ...canonicalPayload, userId: member.userId },
        },
        {
          label: "Foreign ownerUserId field",
          body: { ...canonicalPayload, ownerUserId: member.userId },
        },
        {
          label: "Visibility shared override field",
          body: { ...canonicalPayload, visibility: "shared" },
        },
        {
          label: "Extra arbitrary field",
          body: { ...canonicalPayload, rawNotification: "Full SMS text" },
        },
        {
          label: "Zero amountMinor",
          body: { ...canonicalPayload, amountMinor: "0" },
        },
        {
          label: "Negative zero amountMinor",
          body: { ...canonicalPayload, amountMinor: "-0" },
        },
        {
          label: "Plus-prefixed non-canonical amountMinor",
          body: { ...canonicalPayload, amountMinor: "+4299" },
        },
        {
          label: "Leading-zero non-canonical amountMinor",
          body: { ...canonicalPayload, amountMinor: "-04299" },
        },
        {
          label: "Decimal amountMinor",
          body: { ...canonicalPayload, amountMinor: "-42.99" },
        },
        {
          label: "Numeric amountMinor instead of string",
          body: { ...canonicalPayload, amountMinor: -4299 },
        },
        {
          label: "Non-UTC offset occurredAt",
          body: { ...canonicalPayload, occurredAt: "2026-12-15T12:34:00+01:00" },
        },
        {
          label: "Date-only occurredAt",
          body: { ...canonicalPayload, occurredAt: "2026-12-15" },
        },
        {
          label: "Invalid calendar date occurredAt",
          body: { ...canonicalPayload, occurredAt: "2026-02-30T12:00:00Z" },
        },
        {
          label: "Lowercase currency",
          body: { ...canonicalPayload, currency: "pln" },
        },
        {
          label: "Multiline merchant notification dump",
          body: { ...canonicalPayload, merchant: "Biedronka\nSaldo: 1234 PLN" },
        },
      ];

      for (const testCase of invalidPayloads) {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/inbox",
          headers: {
            authorization: `Bearer ${ownerPat.token}`,
            "idempotency-key": `invalid-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: {
            ...testCase.body,
            externalEventId: `invalid-${crypto.randomUUID()}`,
          },
        });
        expect(
          res.statusCode,
          `Expected 422 for "${testCase.label}", got ${res.statusCode}: ${res.body}`,
        ).toBe(422);
      }

      // Multipart attachment upload -> 422
      const boundary = "----TresoriumInboxTestBoundary";
      const multipartBody = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="receipt.pdf"',
        "Content-Type: application/pdf",
        "",
        "%PDF-1.4 fake",
        `--${boundary}--`,
        "",
      ].join("\r\n");
      const multipartRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${ownerPat.token}`,
          "idempotency-key": `multipart-${crypto.randomUUID()}`,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: multipartBody,
      });
      expect(multipartRes.statusCode).toBe(422);

      // 9. Unknown alias AND another user's private alias return IDENTICAL 422 error without any account metadata
      const unknownAliasRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${ownerPat.token}`,
          "idempotency-key": `unknown-alias-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          ...canonicalPayload,
          accountAlias: "nonexistent-alias",
          externalEventId: `unknown-alias-${crypto.randomUUID()}`,
        },
      });
      const foreignAliasRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${ownerPat.token}`,
          "idempotency-key": `foreign-alias-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          ...canonicalPayload,
          accountAlias: "member-secret-card",
          externalEventId: `foreign-alias-${crypto.randomUUID()}`,
        },
      });
      expect(unknownAliasRes.statusCode).toBe(422);
      expect(foreignAliasRes.statusCode).toBe(422);
      const unknownErr = ApiErrorSchema.parse(unknownAliasRes.json());
      const foreignErr = ApiErrorSchema.parse(foreignAliasRes.json());
      expect(unknownErr.code).toBe(foreignErr.code);
      expect(unknownErr.message).toBe(foreignErr.message);
      expect(unknownErr.details).toBeUndefined();
      expect(foreignErr.details).toBeUndefined();
      expect(foreignAliasRes.body).not.toContain(memberPrivateAccountId);
      expect(foreignAliasRes.body).not.toContain("Member Private Card");

      // 10. Zero session fallback on POST /api/v1/inbox
      const sessionFallbackRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `session-fallback-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          ...canonicalPayload,
          externalEventId: `session-fallback-${crypto.randomUUID()}`,
        },
      });
      expect(sessionFallbackRes.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(sessionFallbackRes.json()).code).toBe(
        "PAT_REQUIRED",
      );

      // Referenced alias cannot be deleted (409 INBOX_ALIAS_IN_USE)
      const deleteInUseAliasRes = await app.inject({
        method: "DELETE",
        url: "/api/v1/inbox/aliases/personal-card",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `alias-inuse-del-${crypto.randomUUID()}`,
        },
      });
      expect(deleteInUseAliasRes.statusCode).toBe(409);
      expect(ApiErrorSchema.parse(deleteInUseAliasRes.json()).code).toBe(
        "INBOX_ALIAS_IN_USE",
      );

      // 11. Direct receiveInbox() re-verifies module enabled & membership epoch before writing
      const fakeAuth: InboxAuth = {
        ctx: {
          workspace_id: owner.workspaceId,
          user_id: owner.userId,
          role: "owner",
        },
        patId: ownerPat.id,
        source: "android_notification",
        epoch: 1n,
      };
      await enableModules(app, owner, owner.workspaceId, []);
      await expect(
        withScope(
          fakeAuth.ctx,
          (tx) =>
            receiveInbox(tx, fakeAuth, `direct-disabled-${crypto.randomUUID()}`, {
              ...canonicalPayload,
              externalEventId: `direct-disabled-${crypto.randomUUID()}`,
            }),
          { pool: appPool, expectedEpoch: fakeAuth.epoch },
        ),
      ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });

      // Re-enable inbox and verify stale epoch is rejected inside receiveInbox
      await enableModules(app, owner, owner.workspaceId, ["inbox"]);
      await expect(
        withScope(
          fakeAuth.ctx,
          (tx) =>
            receiveInbox(
              tx,
              { ...fakeAuth, epoch: 99n },
              `direct-epoch-${crypto.randomUUID()}`,
              {
                ...canonicalPayload,
                externalEventId: `direct-epoch-${crypto.randomUUID()}`,
              },
            ),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ statusCode: 403, code: "MEMBERSHIP_EPOCH_CHANGED" });

      // 12. ZERO balance, account metadata, or PAT secret in responses OR logs
      const allLogs = logChunks.join("\n");
      expect(allLogs).not.toContain(DISTINCT_BALANCE_MINOR);
      expect(allLogs).not.toContain("9876543.21");
      expect(allLogs).not.toContain(DISTINCT_ACCOUNT_NAME);
      expect(allLogs).not.toContain(ownerPat.token);
      expect(allLogs).not.toContain("4532-0151-1283-0366");
      expect(allLogs).not.toContain("4532015112830366");
      expect(allLogs).not.toContain("482910");
      expect(acceptRes.body).not.toContain(DISTINCT_BALANCE_MINOR);
      expect(acceptRes.body).not.toContain(DISTINCT_ACCOUNT_NAME);
      expect(acceptRes.body).not.toContain(ownerPrivateAccountId);
    } finally {
      await app.close();
    }
  });

  it("enforces PG-backed default 30/min per-token rate limit (31st -> 429) and configurable per-user / per-IP limits", async () => {
    // Part A: Default PG inbox rate limits (30/min per token, 60/min per user, 120/min per IP)
    const appDefault = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
    });

    try {
      const owner = await signUpUser(appDefault, "rl-default");
      await enableModules(appDefault, owner, owner.workspaceId, ["inbox"]);
      const privateAccId = await createAccount(
        appDefault,
        owner,
        owner.workspaceId,
        {
          name: "RateLimit Private",
          visibility: "private",
        },
      );

      const aliasRes = await appDefault.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/personal-card",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `rl-alias-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: privateAccId },
      });
      expect(aliasRes.statusCode).toBe(200);

      const patA = await mintInboxPat(
        appDefault,
        owner,
        owner.workspaceId,
        "android_notification",
        "RL Token A",
      );

      // 30 requests succeed with 202 { accepted: true }
      for (let i = 1; i <= 30; i += 1) {
        const res = await appDefault.inject({
          method: "POST",
          url: "/api/v1/inbox",
          headers: {
            authorization: `Bearer ${patA.token}`,
            "idempotency-key": `rl-tok-${i}`,
            "content-type": "application/json",
          },
          payload: {
            amountMinor: "-100",
            currency: "PLN",
            occurredAt: "2026-12-15T12:34:00Z",
            merchant: "Biedronka",
            accountAlias: "personal-card",
            source: "android_notification",
            externalEventId: `rl-evt-${i}`,
          },
        });
        expect(res.statusCode, `Request #${i} should be 202`).toBe(202);
        expect(res.json()).toEqual({ accepted: true });
      }

      // Backdate last_used_at right before the 31st request to prove throttled requests
      // short-circuit BEFORE membership/last_used_at/domain DB queries.
      await adminPool.query(
        `UPDATE auth.personal_access_tokens
         SET last_used_at = '2020-01-01T00:00:00Z'::timestamptz
         WHERE id = $1::uuid`,
        [patA.id],
      );

      // 31st request -> 429 with Retry-After header, backed by auth.rate_limits
      const res31 = await appDefault.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${patA.token}`,
          "idempotency-key": "rl-tok-31",
          "content-type": "application/json",
        },
        payload: {
          amountMinor: "-100",
          currency: "PLN",
          occurredAt: "2026-12-15T12:34:00Z",
          merchant: "Biedronka",
          accountAlias: "personal-card",
          source: "android_notification",
          externalEventId: "rl-evt-31",
        },
      });
      expect(res31.statusCode).toBe(429);
      expect(res31.headers["retry-after"]).toBeDefined();

      const patAfter31 = await adminPool.query<{
        last_used_at: Date | string | null;
      }>(
        `SELECT last_used_at
         FROM auth.personal_access_tokens
         WHERE id = $1::uuid`,
        [patA.id],
      );
      expect(
        patAfter31.rows[0]?.last_used_at
          ? new Date(patAfter31.rows[0].last_used_at).toISOString()
          : null,
      ).toBe("2020-01-01T00:00:00.000Z");

      const pgBucketCheck = await authPool.query<{
        bucket_key: string;
        hit_count: number;
      }>(
        `SELECT bucket_key, hit_count
         FROM auth.rate_limits
         WHERE bucket_key LIKE 'inbox:%'`,
      );
      expect(
        pgBucketCheck.rows.some(
          (row) => row.bucket_key === `inbox:pat:${patA.id}` && row.hit_count >= 31,
        ),
      ).toBe(true);
    } finally {
      await appDefault.close();
    }

    // Part B: Configurable per-user & per-IP PG limits
    const appCustom = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
      inboxRateLimit: {
        tokenMax: 2,
        userMax: 3,
        ipMax: 4,
        timeWindowMs: 60_000,
      },
    });

    let probeUserId = "";
    let probeRegularPatId = "";
    let probeRegularPatToken = "";

    try {
      const user1 = await signUpUser(appCustom, "rl-u1");
      const user2 = await signUpUser(appCustom, "rl-u2");
      const user3 = await signUpUser(appCustom, "rl-u3");
      const userMismatch = await signUpUser(appCustom, "rl-mismatch");
      const userDisabled = await signUpUser(appCustom, "rl-disabled");
      const probeUser = await signUpUser(appCustom, "rl-probe");
      probeUserId = probeUser.userId;

      await enableModules(appCustom, user1, user1.workspaceId, ["inbox"]);
      await enableModules(appCustom, user2, user2.workspaceId, ["inbox"]);
      await enableModules(appCustom, user3, user3.workspaceId, ["inbox"]);
      await enableModules(appCustom, userMismatch, userMismatch.workspaceId, [
        "inbox",
      ]);
      await enableModules(appCustom, userDisabled, userDisabled.workspaceId, [
        "inbox",
      ]);
      await enableModules(appCustom, probeUser, probeUser.workspaceId, [
        "inbox",
      ]);

      const u1Acc = await createAccount(appCustom, user1, user1.workspaceId, {
        name: "U1 Priv",
        visibility: "private",
      });
      const u2Acc = await createAccount(appCustom, user2, user2.workspaceId, {
        name: "U2 Priv",
        visibility: "private",
      });
      const u3Acc = await createAccount(appCustom, user3, user3.workspaceId, {
        name: "U3 Priv",
        visibility: "private",
      });
      await appCustom.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/card",
        headers: {
          origin: ORIGIN,
          cookie: user1.jar.header(),
          "x-csrf-token": user1.csrfToken,
          "x-workspace-id": user1.workspaceId,
          "idempotency-key": `u1-al-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: u1Acc },
      });
      await appCustom.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/card",
        headers: {
          origin: ORIGIN,
          cookie: user2.jar.header(),
          "x-csrf-token": user2.csrfToken,
          "x-workspace-id": user2.workspaceId,
          "idempotency-key": `u2-al-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: u2Acc },
      });
      await appCustom.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/card",
        headers: {
          origin: ORIGIN,
          cookie: user3.jar.header(),
          "x-csrf-token": user3.csrfToken,
          "x-workspace-id": user3.workspaceId,
          "idempotency-key": `u3-al-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: { accountId: u3Acc },
      });

      const u1Pat1 = await mintInboxPat(
        appCustom,
        user1,
        user1.workspaceId,
        "android_notification",
        "U1 T1",
      );
      const u1Pat2 = await mintInboxPat(
        appCustom,
        user1,
        user1.workspaceId,
        "ios_shortcuts",
        "U1 T2",
      );
      const u2Pat1 = await mintInboxPat(
        appCustom,
        user2,
        user2.workspaceId,
        "telegram_bot",
        "U2 T1",
      );
      const u3Pat1 = await mintInboxPat(
        appCustom,
        user3,
        user3.workspaceId,
        "android_notification",
        "U3 T1",
      );
      const mismatchPat = await mintInboxPat(
        appCustom,
        userMismatch,
        userMismatch.workspaceId,
        "android_notification",
        "Mismatch T1",
      );
      const disabledPat = await mintInboxPat(
        appCustom,
        userDisabled,
        userDisabled.workspaceId,
        "android_notification",
        "Disabled T1",
      );
      await enableModules(appCustom, userDisabled, userDisabled.workspaceId, []);

      const probeRegularPatRes = await appCustom.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: probeUser.jar.header(),
          "x-csrf-token": probeUser.csrfToken,
          "x-workspace-id": probeUser.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          name: "Non-Inbox Probe PAT",
          scopes: ["read:accounts"],
          expiresInDays: 30,
        },
      });
      expect(probeRegularPatRes.statusCode).toBe(201);
      const probeRegularPatJson = probeRegularPatRes.json() as {
        id: string;
        token: string;
      };
      probeRegularPatId = probeRegularPatJson.id;
      probeRegularPatToken = probeRegularPatJson.token;

      const sendEvt = (
        token: string,
        source: string,
        id: string,
        remoteAddress: string,
      ) =>
        appCustom.inject({
          method: "POST",
          url: "/api/v1/inbox",
          remoteAddress,
          headers: {
            authorization: `Bearer ${token}`,
            "idempotency-key": `custom-${id}`,
            "content-type": "application/json",
          },
          payload: {
            amountMinor: "-250",
            currency: "PLN",
            occurredAt: "2026-12-15T12:34:00Z",
            merchant: "Biedronka",
            accountAlias: "card",
            source,
            externalEventId: `custom-evt-${id}`,
          },
        });

      // User1 sends 2 via Pat1 (reaches tokenMax=2) + 1 via Pat2 (reaches userMax=3) on distinct IPs -> 2nd on Pat2 hits userMax=3 -> 429!
      expect((await sendEvt(u1Pat1.token, "android_notification", "1", "10.0.0.1")).statusCode).toBe(202);
      expect((await sendEvt(u1Pat1.token, "android_notification", "2", "10.0.0.2")).statusCode).toBe(202);
      expect((await sendEvt(u1Pat2.token, "ios_shortcuts", "3", "10.0.0.3")).statusCode).toBe(202);
      expect((await sendEvt(u1Pat2.token, "ios_shortcuts", "4", "10.0.0.4")).statusCode).toBe(429);

      // Same IP (10.0.9.9) across multiple tokens/users hits ipMax=4 -> 5th request from 10.0.9.9
      // with a FRESH unexhausted user/token MUST hit ipMax=4 -> 429!
      const u2Pat2 = await mintInboxPat(
        appCustom,
        user2,
        user2.workspaceId,
        "android_tasker",
        "U2 T2",
      );
      expect((await sendEvt(u2Pat1.token, "telegram_bot", "ip1", "10.0.9.9")).statusCode).toBe(202);
      expect((await sendEvt(u2Pat1.token, "telegram_bot", "ip2", "10.0.9.9")).statusCode).toBe(202);
      expect((await sendEvt(u2Pat2.token, "android_tasker", "ip3", "10.0.9.9")).statusCode).toBe(202);
      // 4th from 10.0.9.9 hits userMax=3 (so IP counter increments to 4)
      expect((await sendEvt(u2Pat2.token, "android_tasker", "ip4", "10.0.9.9")).statusCode).toBe(429);

      // 5th from 10.0.9.9 uses brand-new unexhausted user3 / u3Pat1 -> MUST be blocked strictly by ipMax=4!
      const resIp5 = await sendEvt(u3Pat1.token, "android_notification", "ip5", "10.0.9.9");
      expect(resIp5.statusCode).toBe(429);
      expect(resIp5.headers["retry-after"]).toBeDefined();

      const ipBucketRes = await authPool.query<{
        bucket_key: string;
        hit_count: number;
      }>(
        `SELECT bucket_key, hit_count
         FROM auth.rate_limits
         WHERE bucket_key IN ($1::text, $2::text, $3::text)`,
        [
          "inbox:ip:10.0.9.9",
          `inbox:pat:${u3Pat1.id}`,
          `inbox:user:${user3.userId}`,
        ],
      );
      const ipBucketMap = new Map(
        ipBucketRes.rows.map((r) => [r.bucket_key, Number(r.hit_count)]),
      );
      expect(ipBucketMap.get("inbox:ip:10.0.9.9")).toBe(5);
      // Short-circuited in onRequest before actor limiter ran:
      expect(ipBucketMap.has(`inbox:pat:${u3Pat1.id}`)).toBe(false);
      expect(ipBucketMap.has(`inbox:user:${user3.userId}`)).toBe(false);

      // Confirm u3Pat1 / user3 are genuinely unexhausted from a different IP -> 202
      expect((await sendEvt(u3Pat1.token, "android_notification", "ip6-other", "10.0.9.10")).statusCode).toBe(202);

      // Rejected source-mismatch calls MUST still increment actor rate-limit buckets and throttle at tokenMax + 1
      const mm1 = await sendEvt(mismatchPat.token, "telegram_bot", "mm1", "10.0.10.1");
      expect(mm1.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(mm1.json()).code).toBe("INBOX_SOURCE_MISMATCH");
      const mm2 = await sendEvt(mismatchPat.token, "telegram_bot", "mm2", "10.0.10.2");
      expect(mm2.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(mm2.json()).code).toBe("INBOX_SOURCE_MISMATCH");

      const mmBuckets = await authPool.query<{
        bucket_key: string;
        hit_count: number;
      }>(
        `SELECT bucket_key, hit_count
         FROM auth.rate_limits
         WHERE bucket_key IN ($1::text, $2::text)`,
        [`inbox:pat:${mismatchPat.id}`, `inbox:user:${userMismatch.userId}`],
      );
      const mmBucketMap = new Map(
        mmBuckets.rows.map((r) => [r.bucket_key, Number(r.hit_count)]),
      );
      expect(mmBucketMap.get(`inbox:pat:${mismatchPat.id}`)).toBe(2);
      expect(mmBucketMap.get(`inbox:user:${userMismatch.userId}`)).toBe(2);

      const mm3 = await sendEvt(mismatchPat.token, "telegram_bot", "mm3", "10.0.10.3");
      expect(mm3.statusCode).toBe(429);

      // Rejected disabled-module calls MUST still increment actor rate-limit buckets and throttle at tokenMax + 1
      const dis1 = await sendEvt(disabledPat.token, "android_notification", "dis1", "10.0.11.1");
      expect(dis1.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(dis1.json()).code).toBe("MODULE_DISABLED");
      const dis2 = await sendEvt(disabledPat.token, "android_notification", "dis2", "10.0.11.2");
      expect(dis2.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(dis2.json()).code).toBe("MODULE_DISABLED");

      const disBuckets = await authPool.query<{
        bucket_key: string;
        hit_count: number;
      }>(
        `SELECT bucket_key, hit_count
         FROM auth.rate_limits
         WHERE bucket_key IN ($1::text, $2::text)`,
        [`inbox:pat:${disabledPat.id}`, `inbox:user:${userDisabled.userId}`],
      );
      const disBucketMap = new Map(
        disBuckets.rows.map((r) => [r.bucket_key, Number(r.hit_count)]),
      );
      expect(disBucketMap.get(`inbox:pat:${disabledPat.id}`)).toBe(2);
      expect(disBucketMap.get(`inbox:user:${userDisabled.userId}`)).toBe(2);

      const dis3 = await sendEvt(disabledPat.token, "android_notification", "dis3", "10.0.11.3");
      expect(dis3.statusCode).toBe(429);
    } finally {
      await appCustom.close();
    }

    // Part C: Trailing-slash POST /api/v1/inbox/ MUST NOT bypass global IP rate limiting,
    // and non-inbox PATs probing POST /api/v1/inbox MUST still hit account rate limiting
    const appGlobal = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: {
        ipMax: 2,
        ipTimeWindowMs: 60_000,
        accountMax: 2,
        accountTimeWindowMs: 60_000,
      },
      inboxRateLimit: {
        tokenMax: 2,
        userMax: 3,
        ipMax: 5,
        timeWindowMs: 60_000,
      },
    });

    try {
      const slash1 = await appGlobal.inject({
        method: "POST",
        url: "/api/v1/inbox/",
        remoteAddress: "10.0.12.1",
        headers: { "content-type": "application/json" },
        payload: {},
      });
      expect(slash1.statusCode).toBe(404);

      const slash2 = await appGlobal.inject({
        method: "POST",
        url: "/api/v1/inbox///",
        remoteAddress: "10.0.12.1",
        headers: { "content-type": "application/json" },
        payload: {},
      });
      expect(slash2.statusCode).toBe(404);

      const slash3 = await appGlobal.inject({
        method: "POST",
        url: "/api/v1/inbox/",
        remoteAddress: "10.0.12.1",
        headers: { "content-type": "application/json" },
        payload: {},
      });
      expect(slash3.statusCode).toBe(429);

      const slash4 = await appGlobal.inject({
        method: "POST",
        url: "/api/v1/inbox///",
        remoteAddress: "10.0.12.1",
        headers: { "content-type": "application/json" },
        payload: {},
      });
      expect(slash4.statusCode).toBe(429);

      const slashBuckets = await authPool.query<{
        bucket_key: string;
        hit_count: number;
      }>(
        `SELECT bucket_key, hit_count
         FROM auth.rate_limits
         WHERE bucket_key IN ('ip:10.0.12.1', 'inbox:ip:10.0.12.1')`,
      );
      const slashBucketMap = new Map(
        slashBuckets.rows.map((r) => [r.bucket_key, Number(r.hit_count)]),
      );
      expect(slashBucketMap.get("ip:10.0.12.1")).toBeGreaterThanOrEqual(3);
      expect(slashBucketMap.has("inbox:ip:10.0.12.1")).toBe(false);

      // Non-inbox PAT probing POST /api/v1/inbox must hit enforceAccountRateLimit (accountMax=2)
      const sendProbe = (id: string, remoteAddress: string) =>
        appGlobal.inject({
          method: "POST",
          url: "/api/v1/inbox",
          remoteAddress,
          headers: {
            authorization: `Bearer ${probeRegularPatToken}`,
            "idempotency-key": `probe-${id}`,
            "content-type": "application/json",
          },
          payload: {
            amountMinor: "-250",
            currency: "PLN",
            occurredAt: "2026-12-15T12:34:00Z",
            merchant: "Biedronka",
            accountAlias: "card",
            source: "android_notification",
            externalEventId: `probe-evt-${id}`,
          },
        });

      const probe1 = await sendProbe("1", "10.0.13.1");
      expect(probe1.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(probe1.json()).code).toBe("INSUFFICIENT_SCOPE");

      const probe2 = await sendProbe("2", "10.0.13.2");
      expect(probe2.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(probe2.json()).code).toBe("INSUFFICIENT_SCOPE");

      const probe3 = await sendProbe("3", "10.0.13.3");
      expect(probe3.statusCode).toBe(429);

      const probeBuckets = await authPool.query<{
        bucket_key: string;
        hit_count: number;
      }>(
        `SELECT bucket_key, hit_count
         FROM auth.rate_limits
         WHERE bucket_key IN ($1::text, $2::text)`,
        [`acct:${probeUserId}`, `inbox:pat:${probeRegularPatId}`],
      );
      const probeBucketMap = new Map(
        probeBuckets.rows.map((r) => [r.bucket_key, Number(r.hit_count)]),
      );
      expect(probeBucketMap.get(`acct:${probeUserId}`)).toBeGreaterThanOrEqual(3);
      expect(probeBucketMap.has(`inbox:pat:${probeRegularPatId}`)).toBe(false);
    } finally {
      await appGlobal.close();
    }
  });

  it("enforces auth-runtime isolation, export/restore registration, docs/inbox-recipes.md, Security UI alias gating, EN/PL parity, and OpenAPI 3.0.3 parity", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");

    // 1. apps/api/src/inbox.ts MUST NOT import auth.ts or reference authPool/authRuntime
    const inboxSrc = await fs.readFile(
      path.join(repoRoot, "apps/api/src/inbox.ts"),
      "utf8",
    );
    expect(inboxSrc).toContain("authorizeInbox");
    expect(inboxSrc).toContain("registerV1CustomRouteMetadata");
    expect(inboxSrc).not.toMatch(/from\s+["']\.\/auth(?:\.js)?["']/);
    expect(inboxSrc).not.toMatch(/\bauthPool\b|\bauthRuntime\b|\bgetAuthRuntime\b/);

    // 2. Export & Restore registrations include inbox_aliases and inbox_events in FK order
    const exportNames = EXPORTABLE_TABLES.map((t) => t.tableName);
    expect(exportNames).toContain("inbox_aliases");
    expect(exportNames).toContain("inbox_events");
    const restoreNames = RESTORE_SECTIONS.map((s) => s.tableName);
    expect(restoreNames).toContain("inbox_aliases");
    expect(restoreNames).toContain("inbox_events");
    expect(restoreNames.indexOf("accounts")).toBeLessThan(
      restoreNames.indexOf("inbox_aliases"),
    );
    expect(restoreNames.indexOf("inbox_aliases")).toBeLessThan(
      restoreNames.indexOf("inbox_events"),
    );

    // 3. docs/inbox-recipes.md documents MacroDroid, Tasker, Apple Shortcuts (with Wallet caveat & manual amount), Telegram bot, minimal POST, zero secrets/full notifications
    const recipesDoc = await fs.readFile(
      path.join(repoRoot, "docs/inbox-recipes.md"),
      "utf8",
    );
    expect(recipesDoc).toContain("POST /api/v1/inbox");
    expect(recipesDoc).toContain("Idempotency-Key");
    expect(recipesDoc).toContain("https://macrodroid.com/");
    expect(recipesDoc).toContain(
      "https://tasker.joaoapps.com/userguide/en/help/eh_new_notification.html",
    );
    expect(recipesDoc).toContain(
      "https://support.apple.com/en-ie/guide/shortcuts/welcome/ios",
    );
    expect(recipesDoc).toContain("https://core.telegram.org/bots/api");
    expect(recipesDoc).toMatch(/Wallet/i);
    expect(recipesDoc).not.toMatch(/trs_pat_[A-Za-z0-9_-]{20,}/);
    expect(recipesDoc).not.toMatch(/\b4\d{3}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/);

    // 4. Security.tsx private alias UI stays gated on inboxModuleEnabled & EN/PL inbox.json parity
    const securitySrc = await fs.readFile(
      path.join(repoRoot, "apps/web/src/features/Security.tsx"),
      "utf8",
    );
    expect(securitySrc).toContain('data-testid="inbox-aliases-section"');
    expect(securitySrc).toContain('data-testid="inbox-alias-form"');
    expect(() => assertM3v2Namespaces()).not.toThrow();
    const enInbox = loadWebLocaleNamespaces("en").inbox as {
      inbox?: { aliases?: Record<string, unknown> };
    };
    const plInbox = loadWebLocaleNamespaces("pl").inbox as {
      inbox?: { aliases?: Record<string, unknown> };
    };
    expect(enInbox.inbox?.aliases).toBeDefined();
    expect(plInbox.inbox?.aliases).toBeDefined();

    // 5. OpenAPI 3.0.3 parity includes POST /api/v1/inbox (pat_only, 202) and PUT /api/v1/inbox/aliases/{alias} (session_only)
    const generated = buildOpenApiDocument();
    const postInboxOp = generated.paths["/api/v1/inbox"]?.post;
    expect(postInboxOp).toBeDefined();
    expect(postInboxOp?.["x-scope"]).toBe("write:inbox");
    expect(postInboxOp?.["x-module"]).toBe("inbox");
    expect(postInboxOp?.["x-idempotent"]).toBe(true);
    expect(postInboxOp?.security).toEqual([{ bearerPat: [] }]);
    expect(postInboxOp?.responses["202"]).toBeDefined();

    const putAliasOp = generated.paths["/api/v1/inbox/aliases/{alias}"]?.put;
    expect(putAliasOp).toBeDefined();
    expect(putAliasOp?.["x-module"]).toBe("inbox");
    expect(putAliasOp?.security).toEqual([{ cookieSession: [] }]);

    const committedRaw = await fs.readFile(
      path.join(repoRoot, "packages/contracts/openapi.json"),
      "utf8",
    );
    expect(committedRaw).toBe(serializeOpenApiDocument(generated));
  });

  it("accepts all docs/inbox-recipes.md externalEventId formats & RFC 4122 UUIDs while strictly rejecting real PAN/CVV/PIN and normalized/natural-language OTP bypasses", () => {
    const baseEvent = {
      amountMinor: "-4299",
      currency: "PLN",
      occurredAt: "2026-12-15T12:34:00Z",
      merchant: "Biedronka",
      accountAlias: "personal-card",
      source: "android_notification",
      externalEventId: "local-event-42",
    };

    // 1. Every recipe externalEventId pattern from docs/inbox-recipes.md + random/adversarial RFC 4122 UUIDs MUST pass
    const validRecipeExternalIds = [
      "local-event-42",
      "md-1797359620000-42",
      "tasker-1797359620000-213",
      "ios-1797359620000",
      "ios-20261215T123400Z-8472",
      "tg-123456789-42",
      "tg-1001234567890-42",
      "424c4423-4727-4479-8446-50a78ba7537c",
      "unknown-alias-424c4423-4727-4479-8446-50a78ba7537c",
      "ios-424c4423-4727-4479-8446-50a78ba7537c",
      "evt-2000000000000-99",
    ];
    for (const externalEventId of validRecipeExternalIds) {
      expect(
        detectInboxForbiddenContent(externalEventId, {
          allowEpochMsRecipeId: true,
        }),
        `forbidden content false positive on ${externalEventId}`,
      ).toBeNull();
      expect(
        InboxEventInputSchema.safeParse({ ...baseEvent, externalEventId })
          .success,
        `InboxEventInputSchema rejected valid recipe ID ${externalEventId}`,
      ).toBe(true);
    }

    // 1b. [Block 1 C1] Synthetic Luhn-valid 19-digit BIN-6 grouped PANs with epoch-ms-like tails MUST be
    //     rejected by InboxEventInputSchema (422) AND masked by maskCardSecretsInImportedText!
    const bin6EpochPanVectors = [
      "411111 1797359620000",
      "411111-1797359620000",
      "622126 1797359620003",
      "622126-1797359620003",
      "evt-411111-1797359620000",
      "evt-622126-1797359620003",
    ];
    for (const pan of bin6EpochPanVectors) {
      expect(detectCardSecretInText(pan), `cardSecrets missed ${pan}`).toEqual({
        kind: "pan_sequence",
      });
      const masked = maskCardSecretsInImportedText(pan);
      expect(masked, `maskCardSecretsInImportedText left raw ${pan}`).not.toContain(
        "179735962",
      );
      expect(
        InboxEventInputSchema.safeParse({ ...baseEvent, merchant: `Shop ${pan}` })
          .success,
        `InboxEventInputSchema accepted BIN-6 PAN in merchant: ${pan}`,
      ).toBe(false);
      if (!pan.includes(" ")) {
        expect(
          InboxEventInputSchema.safeParse({ ...baseEvent, externalEventId: pan })
            .success,
          `InboxEventInputSchema accepted BIN-6 PAN in externalEventId: ${pan}`,
        ).toBe(false);
      }
    }

    // 2. Real card PANs (Visa 13/16, MC, Amex, Discover, JCB, Diners, UnionPay) & CVV/CVC/CID/PIN MUST still be rejected in ALL text fields
    const realCardSecrets = [
      "4222222222222", // Visa 13-digit
      "4532015112830366", // Visa 16-digit
      "5500-0000-0000-0004", // Mastercard
      "378282246310005", // Amex 15-digit
      "6011111111111117", // Discover 16-digit
      "3528000000000007", // JCB 16-digit
      "30569309025904", // Diners 14-digit
      "6221260000000000", // UnionPay 16-digit
      "cvv-739",
      "cvc-4821",
      "cid-918",
      "pin-8642",
    ];
    for (const secret of realCardSecrets) {
      expect(
        detectInboxForbiddenContent(secret),
        `Expected card_secret for ${secret}`,
      ).toBe("card_secret");
      for (const field of [
        "merchant",
        "externalEventId",
        "accountAlias",
        "source",
      ] as const) {
        const candidate =
          field === "externalEventId"
            ? `tasker-1797359620000-${secret}`
            : field === "accountAlias" || field === "source"
              ? `card-${secret.toLowerCase()}`
              : `Shop ${secret}`;
        expect(
          InboxEventInputSchema.safeParse({
            ...baseEvent,
            [field]: candidate,
          }).success,
          `Expected InboxEventInputSchema rejection for ${field}=${candidate}`,
        ).toBe(false);
      }
    }

    // 3. OTP bypass variants (forward, reverse, natural-language, fullwidth & Arabic-Indic Unicode digits) MUST be rejected
    const otpBypassVectors = [
      "123456 is your OTP",
      "Your code is 123456",
      "OTP: １２３４５６",
      "１２３４５６ is your OTP",
      "Your code is １２３４５６",
      "ＯＴＰ：１２３４５６",
      "OTP: ١٢٣٤٥٦",
      "Your verification code is 123456",
      "Your 2FA code is 482910",
      "Twój kod to 123456",
      "123456 to Twój kod",
      "123456 is your code",
      "123 456 is your verification code",
      "Code: 123456",
      // [Block 1 I9] Grouped, asymmetric & delimited OTPs MUST be rejected
      "OTP 12 34 56",
      "12-34-56 OTP",
      "kod 12 34 56",
      "OTP_123456",
      "123456_OTP",
      "blik_123456",
      "code_482910",
      "OTP 1 2 3 4 5 6",
      "OTP_1_2_3_4_5_6",
      "OTP 12 3456",
      "OTP 12.34.56",
      "1 2 3 4 5 6 OTP",
      "12.34.56 BLIK",
      "OTP: １ ２ ３ ４ ５ ６",
      "OTP: ١ ٢ ٣ ٤ ٥ ٦",
      "12.34.56 is your verification code",
      // [Block 1 I9 round 3] Remaining grouped OTP delimiters (:, =, /, Unicode en/em dashes)
      "OTP 12:34:56",
      "OTP 12=34=56",
      "OTP 12/34/56",
      "OTP 12–34–56",
      "OTP 12—34—56",
      "12:34:56 OTP",
      "12=34=56 OTP",
      "12/34/56 OTP",
      "12–34–56 OTP",
    ];
    for (const vector of otpBypassVectors) {
      expect(
        detectInboxForbiddenContent(vector),
        `Expected otp_or_auth_code for "${vector}"`,
      ).toBe("otp_or_auth_code");
      expect(
        InboxEventInputSchema.safeParse({ ...baseEvent, merchant: vector })
          .success,
        `Expected InboxEventInputSchema rejection for merchant="${vector}"`,
      ).toBe(false);
    }

    // 4. Legitimate merchant names with numbers MUST remain accepted
    const legitimateMerchants = [
      "Biedronka",
      "Lidl 1234",
      "Orlen 123456",
      "Media Markt 2026",
      "Sklep 42",
      "Żabka Z2341",
      "Żabka 12/34",
      "Dress Code 42",
      "Dress Code 2026",
      "Bar Code 123",
      "Barcode 482910",
      "Sklep u Kodaka 1234",
      "Tanning Salon 123",
    ];
    for (const merchant of legitimateMerchants) {
      expect(
        detectInboxForbiddenContent(merchant),
        `Unexpected forbidden hit on legitimate merchant "${merchant}"`,
      ).toBeNull();
      expect(
        InboxEventInputSchema.safeParse({ ...baseEvent, merchant }).success,
        `Legitimate merchant "${merchant}" should be accepted`,
      ).toBe(true);
    }
  });

  it("[Block 1 I10 & I11] deduplicates webhook retries by immutable ingestion_digest after user edits, and enforces optimistic concurrency (expectedRevision) on inbox alias PUT & DELETE", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });
    try {
      const user = await signUpUser(app, "inbox-digest-occ");
      await enableModules(app, user, user.workspaceId, ["inbox"]);

      const acc1Id = await createAccount(app, user, user.workspaceId, {
        name: "Card A",
        visibility: "private",
      });
      const acc2Id = await createAccount(app, user, user.workspaceId, {
        name: "Card B",
        visibility: "private",
      });

      // 1. Create alias "occ-card" -> revision 1
      const createAliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/occ-card",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "x-workspace-id": user.workspaceId,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { accountId: acc1Id },
      });
      expect(createAliasRes.statusCode).toBe(200);
      const aliasV1 = (createAliasRes.json() as { alias: { revision: string } })
        .alias;
      expect(aliasV1.revision).toBe("1");

      // 2. [I11] Updating alias with matching expectedRevision=1 succeeds -> revision 2
      const updateAliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/occ-card",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "x-workspace-id": user.workspaceId,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { accountId: acc2Id, expectedRevision: "1" },
      });
      expect(updateAliasRes.statusCode).toBe(200);
      expect(
        (updateAliasRes.json() as { alias: { revision: string; accountId: string } })
          .alias,
      ).toMatchObject({ revision: "2", accountId: acc2Id });

      // 3. [I11] Updating alias with STALE expectedRevision=1 -> 409 REVISION_CONFLICT
      const stalePutRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/occ-card",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "x-workspace-id": user.workspaceId,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { accountId: acc1Id, expectedRevision: "1" },
      });
      expect(stalePutRes.statusCode).toBe(409);
      expect(ApiErrorSchema.parse(stalePutRes.json()).code).toBe(
        "REVISION_CONFLICT",
      );

      // 4. [I11] Deleting alias with STALE expectedRevision=1 -> 409 REVISION_CONFLICT
      const staleDelRes = await app.inject({
        method: "DELETE",
        url: "/api/v1/inbox/aliases/occ-card?expectedRevision=1",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "x-workspace-id": user.workspaceId,
          "idempotency-key": crypto.randomUUID(),
        },
      });
      expect(staleDelRes.statusCode).toBe(409);
      expect(ApiErrorSchema.parse(staleDelRes.json()).code).toBe(
        "REVISION_CONFLICT",
      );

      // 5. [I11] Deleting alias with current expectedRevision=2 -> 204
      const okDelRes = await app.inject({
        method: "DELETE",
        url: "/api/v1/inbox/aliases/occ-card?expectedRevision=2",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "x-workspace-id": user.workspaceId,
          "idempotency-key": crypto.randomUUID(),
        },
      });
      expect(okDelRes.statusCode).toBe(204);

      // 6. [I10] Ingest event, edit merchant & amount via PATCH, then retry original webhook
      //    payload under a FRESH Idempotency-Key -> MUST replay 202 (NOT false 409)!
      const digestAliasRes = await app.inject({
        method: "PUT",
        url: "/api/v1/inbox/aliases/digest-card",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "x-workspace-id": user.workspaceId,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { accountId: acc1Id },
      });
      expect(digestAliasRes.statusCode).toBe(200);
      const pat = await mintInboxPat(
        app,
        user,
        user.workspaceId,
        "android_notification",
      );
      const originalWebhook = {
        amountMinor: "-4299",
        currency: "PLN",
        occurredAt: "2026-12-15T12:34:00Z",
        merchant: "Biedronka Raw",
        accountAlias: "digest-card",
        source: "android_notification",
        externalEventId: "tasker-1797359620000-77",
      };
      const firstPost = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${pat.token}`,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: originalWebhook,
      });
      expect(firstPost.statusCode).toBe(202);

      const listRes = await app.inject({
        method: "GET",
        url: "/api/v1/inbox?state=pending",
        headers: { cookie: user.jar.header() },
      });
      expect(listRes.statusCode).toBe(200);
      const evt = (
        listRes.json() as {
          events: Array<{ id: string; revision: string }>;
        }
      ).events[0]!;

      // User edits merchant and amount via PATCH /api/v1/inbox/:id
      const patchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/inbox/${evt.id}`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: evt.revision,
          merchant: "Biedronka Clean User Name",
          amountMinor: "-4500",
        },
      });
      expect(patchRes.statusCode).toBe(200);

      // Webhook retries EXACT original payload with a FRESH Idempotency-Key -> 202 replayed (zero 409!)
      const retryAfterPatch = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${pat.token}`,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: originalWebhook,
      });
      expect(retryAfterPatch.statusCode).toBe(202);
      expect(retryAfterPatch.headers["idempotency-replayed"]).toBe("true");
      expect(retryAfterPatch.json()).toEqual({ accepted: true });

      // Genuinely different webhook content under same (source, externalEventId) STILL returns 409!
      const conflictRetry = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${pat.token}`,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          ...originalWebhook,
          amountMinor: "-9999",
        },
      });
      expect(conflictRetry.statusCode).toBe(409);
      expect(ApiErrorSchema.parse(conflictRetry.json()).code).toBe(
        "INBOX_EXTERNAL_EVENT_CONFLICT",
      );
    } finally {
      await app.close();
    }
  });
});
