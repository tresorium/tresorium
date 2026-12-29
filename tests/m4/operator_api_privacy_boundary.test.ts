import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import { seedOperatorRuntimeSettings } from "../../apps/api/src/bootstrap.js";
import {
  buildOperatorAllowedNetworkBlockList,
  DEFAULT_OPERATOR_JWS_AUDIENCE,
  DEFAULT_OPERATOR_JWS_ISSUER,
  type OperatorJwsAlgorithm,
} from "../../apps/api/src/entitlements.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  getExpectedMigrationVersions,
  migrate,
} from "../../packages/db/src/index.js";
import {
  createTestDatabase,
  type TestDatabase,
  type TestPgPool,
} from "../pg.js";

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function generateTestKeyPair(alg: OperatorJwsAlgorithm): {
  privateKey: crypto.KeyObject;
  publicKey: crypto.KeyObject;
  publicJwk: Record<string, unknown>;
} {
  const pair =
    alg === "EdDSA"
      ? crypto.generateKeyPairSync("ed25519")
      : crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicJwk: pair.publicKey.export({ format: "jwk" }) as Record<
      string,
      unknown
    >,
  };
}

function signOperatorRequest(params: {
  privateKey: crypto.KeyObject;
  alg: OperatorJwsAlgorithm;
  kid: string;
  method: string;
  path: string;
  rawBody: Uint8Array;
  nowSec?: number;
  iss?: string;
  aud?: string;
}): string {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const iat = nowSec;
  const exp = iat + 30;
  const claims = {
    iss: params.iss ?? DEFAULT_OPERATOR_JWS_ISSUER,
    aud: params.aud ?? DEFAULT_OPERATOR_JWS_AUDIENCE,
    iat,
    exp,
    jti: crypto.randomUUID(),
    method: params.method.toUpperCase(),
    path: params.path,
    bodySha256: sha256Hex(params.rawBody),
  };

  const encodedHeader = Buffer.from(
    JSON.stringify({ alg: params.alg, kid: params.kid }),
    "utf8",
  ).toString("base64url");
  const encodedPayload = Buffer.from(
    JSON.stringify(claims),
    "utf8",
  ).toString("utf8");
  const encodedPayloadB64 = Buffer.from(encodedPayload, "utf8").toString(
    "base64url",
  );
  const signingInput = Buffer.from(
    `${encodedHeader}.${encodedPayloadB64}`,
    "ascii",
  );

  const sig =
    params.alg === "EdDSA"
      ? crypto.sign(null, signingInput, params.privateKey)
      : crypto.sign("sha256", signingInput, {
          key: params.privateKey,
          dsaEncoding: "ieee-p1363",
        });

  return `${encodedHeader}.${encodedPayloadB64}.${sig.toString("base64url")}`;
}

describe("M4-01 · Loopback/JWS Operator Metadata & Control API (/api/v1/operator/*) & Zero Financial Data Boundary", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let kekKeyring: KekKeyring;

  const ORIGIN = "http://localhost:3475";
  const RP_ID = "localhost";
  const FIXED_NOW_ISO = "2026-12-28T12:00:00.000Z";
  const FIXED_NOW_SEC = Math.floor(Date.parse(FIXED_NOW_ISO) / 1000);

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(65);

    adminPool = db.createPool(db.connectionString);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);
    appPool = db.createPool(appUrl);
    kekKeyring = createKeyring({
      activeVersion: 1,
      keys: {
        1: crypto.randomBytes(32),
      },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  });

  function buildAuthOptions(): AuthOptions {
    return {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      scopePool: appPool,
      keyring: kekKeyring,
      baseURL: ORIGIN,
      rpID: RP_ID,
      rpName: "Tresorium Operator Test",
      secureCookies: false,
      trustedOrigins: [ORIGIN],
    };
  }

  it("returns 404 on all /api/v1/operator/* routes when TRESORIUM_OPERATOR_JWS_PUBLIC_KEY is not configured", async () => {
    const prevKey = process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY;
    const prevKeyFile = process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_FILE;
    const prevKeyNext = process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT;
    const prevKeyNextFile =
      process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT_FILE;
    delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY;
    delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_FILE;
    delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT;
    delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT_FILE;

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      bootstrapDb: bootstrapPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    try {
      const overviewRes = await app.inject({
        method: "GET",
        url: "/api/v1/operator/overview",
      });
      expect(overviewRes.statusCode).toBe(404);

      const settingsRes = await app.inject({
        method: "PATCH",
        url: "/api/v1/operator/settings",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ maxAccounts: 200 }),
      });
      expect(settingsRes.statusCode).toBe(404);

      const accountsRes = await app.inject({
        method: "GET",
        url: "/api/v1/operator/accounts",
      });
      expect(accountsRes.statusCode).toBe(404);
    } finally {
      await app.close();
      if (prevKey !== undefined) {
        process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY = prevKey;
      }
      if (prevKeyFile !== undefined) {
        process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_FILE = prevKeyFile;
      }
      if (prevKeyNext !== undefined) {
        process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT = prevKeyNext;
      }
      if (prevKeyNextFile !== undefined) {
        process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT_FILE = prevKeyNextFile;
      }
    }
  });

  it("enforces JWS auth, live settings mutation, account filtering/escaping/pagination, and strict zero financial data privacy boundary", async () => {
    const edPrimary = generateTestKeyPair("EdDSA");
    const esSecondary = generateTestKeyPair("ES256");
    const rogueKey = generateTestKeyPair("EdDSA");

    const primaryPubJwk = {
      ...edPrimary.publicJwk,
      kid: "ops-ed-1",
      alg: "EdDSA",
    };
    const secondaryPubJwk = {
      ...esSecondary.publicJwk,
      kid: "ops-es-2",
      alg: "ES256",
    };

    // Seed initial runtime settings (maxAccounts = 150, registration_mode = 'open')
    await adminPool.query(
      `UPDATE public.operator_runtime_settings
       SET registration_mode = 'open',
           max_accounts = 150,
           default_trial_days = 90,
           default_grace_days = 60,
           default_max_owned_workspaces = 3,
           default_max_members = 5,
           default_max_storage_bytes = 524288000,
           updated_at = $1::timestamptz
       WHERE id = 1`,
      [FIXED_NOW_ISO],
    );

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      bootstrapDb: bootstrapPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      entitlementsMode: "local_grants",
      publicRegistrationStatus: true,
      operatorJwsPublicKey: JSON.stringify(primaryPubJwk),
      operatorJwsPublicKeyNext: JSON.stringify(secondaryPubJwk),
      now: () => FIXED_NOW_ISO,
      rateLimit: false,
    });

    const emptyBody = new Uint8Array(0);

    try {
      // ------------------------------------------------------------------
      // 1. Seed users across every effectiveStatus + unverified + invited
      // ------------------------------------------------------------------
      const insertUser = async (params: {
        email: string;
        name: string;
        emailVerified: boolean;
        createdAt: string;
      }): Promise<string> => {
        const res = await adminPool.query<{ id: string }>(
          `INSERT INTO auth."user" (name, email, "emailVerified", "createdAt", "updatedAt")
           VALUES ($1::text, $2::text, $3::boolean, $4::timestamptz, $4::timestamptz)
           RETURNING id::text AS id`,
          [params.name, params.email, params.emailVerified, params.createdAt],
        );
        return res.rows[0]!.id;
      };

      const activeOwnerId = await insertUser({
        email: "active.owner@example.com",
        name: "Anna Kowalska",
        emailVerified: true,
        createdAt: "2026-12-20T10:00:00.000Z",
      });
      const expiringSoonId = await insertUser({
        email: "expiring.soon@example.com",
        name: "Jan Nowak",
        emailVerified: true,
        createdAt: "2026-12-19T10:00:00.000Z",
      });
      const expiredGraceId = await insertUser({
        email: "expired.grace@example.com",
        name: "Grace User",
        emailVerified: true,
        createdAt: "2026-12-18T10:00:00.000Z",
      });
      const pastGraceId = await insertUser({
        email: "past.grace@example.com",
        name: "Purge Candidate",
        emailVerified: true,
        createdAt: "2026-12-17T10:00:00.000Z",
      });
      const suspendedId = await insertUser({
        email: "literal_100%\\user@example.com",
        name: "Wildcard_Name%\\Test",
        emailVerified: true,
        createdAt: "2026-12-16T10:00:00.000Z",
      });
      // Pending unverified user (must count in unverifiedPendingUsers, NOT in accounts)
      await insertUser({
        email: "pending.unverified@example.com",
        name: "Pending Unverified",
        emailVerified: false,
        createdAt: "2026-12-28T06:00:00.000Z",
      });
      // Invited household member with no account_entitlements row (must NOT claim slot or appear in /accounts)
      const invitedMemberId = await insertUser({
        email: "invited.member@example.com",
        name: "Invited Household Member",
        emailVerified: true,
        createdAt: "2026-12-21T10:00:00.000Z",
      });

      // Entitlements:
      // activeOwner: active, expires in 60 days, updatesOptIn=true, signupLocale='pl'
      await adminPool.query(
        `INSERT INTO public.account_entitlements (
           owner_user_id, plan_code, status, revision,
           expires_at, grace_until,
           max_owned_workspaces, max_members_per_workspace, max_connections, max_storage_bytes,
           signup_locale, terms_version, terms_accepted_at,
           updates_opt_in, updates_opt_in_at, updated_at
         ) VALUES (
           $1::uuid, 'trial', 'active', 2,
           '2027-02-26T12:00:00.000Z', '2027-04-27T12:00:00.000Z',
           3, 5, NULL, 524288000,
           'pl', '2026-12-28', '2026-12-20T10:00:00.000Z',
           true, '2026-12-20T10:00:00.000Z', '2026-12-20T10:00:00.000Z'
         )`,
        [activeOwnerId],
      );

      // expiringSoon: active, expires in 7 days (within 14d window), updatesOptIn=false
      await adminPool.query(
        `INSERT INTO public.account_entitlements (
           owner_user_id, plan_code, status, revision,
           expires_at, grace_until,
           max_owned_workspaces, max_members_per_workspace, max_connections, max_storage_bytes,
           signup_locale, terms_version, terms_accepted_at,
           updates_opt_in, updates_opt_in_at, expiry_notice_14d_sent_at, updated_at
         ) VALUES (
           $1::uuid, 'trial', 'active', 1,
           '2027-01-04T12:00:00.000Z', '2027-03-05T12:00:00.000Z',
           3, 5, NULL, 524288000,
           'en', '2026-12-28', '2026-12-19T10:00:00.000Z',
           false, NULL, '2026-12-22T08:00:00.000Z', '2026-12-22T08:00:00.000Z'
         )`,
        [expiringSoonId],
      );

      // expiredGrace: expired 10 days ago, graceUntil in 50 days (status still 'active' in DB -> effectiveStatus 'expired')
      await adminPool.query(
        `INSERT INTO public.account_entitlements (
           owner_user_id, plan_code, status, revision,
           expires_at, grace_until,
           max_owned_workspaces, max_members_per_workspace, max_connections, max_storage_bytes,
           signup_locale, updates_opt_in, updated_at
         ) VALUES (
           $1::uuid, 'trial', 'active', 0,
           '2026-12-18T12:00:00.000Z', '2027-02-16T12:00:00.000Z',
           3, 5, NULL, 524288000,
           'de', false, '2026-12-18T10:00:00.000Z'
         )`,
        [expiredGraceId],
      );

      // pastGrace: expired 70 days ago, graceUntil 10 days ago -> effectiveStatus 'past_grace'
      await adminPool.query(
        `INSERT INTO public.account_entitlements (
           owner_user_id, plan_code, status, revision,
           expires_at, grace_until,
           max_owned_workspaces, max_members_per_workspace, max_connections, max_storage_bytes,
           signup_locale, updates_opt_in, purge_notice_30d_sent_at, purge_notice_7d_sent_at, updated_at
         ) VALUES (
           $1::uuid, 'trial', 'expired', 1,
           '2026-10-19T12:00:00.000Z', '2026-12-18T12:00:00.000Z',
           3, 5, NULL, 524288000,
           'fr', false, '2026-11-18T12:00:00.000Z', '2026-12-11T12:00:00.000Z', '2026-12-11T12:00:00.000Z'
         )`,
        [pastGraceId],
      );

      // suspended: status='suspended' -> effectiveStatus 'suspended'
      await adminPool.query(
        `INSERT INTO public.account_entitlements (
           owner_user_id, plan_code, status, revision,
           expires_at, grace_until,
           max_owned_workspaces, max_members_per_workspace, max_connections, max_storage_bytes,
           signup_locale, updates_opt_in, updated_at
         ) VALUES (
           $1::uuid, 'trial', 'suspended', 4,
           '2027-02-01T12:00:00.000Z', '2027-04-02T12:00:00.000Z',
           3, 5, NULL, 524288000,
           'en', false, '2026-12-25T10:00:00.000Z'
         )`,
        [suspendedId],
      );

      // Provision 2 workspaces for activeOwner (personal + household) and invite invitedMember
      const personalWsRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.workspaces (
           kind, base_currency, timezone, country, enabled_modules,
           personal_owner_user_id, billing_owner_user_id
         ) VALUES ('personal', 'PLN', 'Europe/Warsaw', 'PL', '[]'::jsonb, $1::uuid, $1::uuid)
         RETURNING id::text AS id`,
        [activeOwnerId],
      );
      const personalWsId = personalWsRes.rows[0]!.id;

      const householdWsRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.workspaces (
           kind, name, base_currency, timezone, country, enabled_modules,
           personal_owner_user_id, billing_owner_user_id
         ) VALUES ('household', 'CANARY_HOUSEHOLD_WS_NAME', 'PLN', 'Europe/Warsaw', 'PL', '["household"]'::jsonb, NULL, $1::uuid)
         RETURNING id::text AS id`,
        [activeOwnerId],
      );
      const householdWsId = householdWsRes.rows[0]!.id;

      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1::uuid, $3::uuid, 'owner', 'active'),
                ($2::uuid, $3::uuid, 'owner', 'active'),
                ($2::uuid, $4::uuid, 'member', 'active')`,
        [personalWsId, householdWsId, activeOwnerId, invitedMemberId],
      );

      const scopeRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
         VALUES ($1::uuid, $2::uuid, 'shared')
         RETURNING id::text AS id`,
        [personalWsId, activeOwnerId],
      );
      const sharedScopeId = scopeRes.rows[0]!.id;

      // Seed sensitive financial data + documents (including a deleted doc that MUST NOT count)
      const accRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'CANARY_SECRET_ACCOUNT_NAME_991', 'checking', 'PLN', 987654321, '2026-01-01'
         )
         RETURNING id::text AS id`,
        [personalWsId, sharedScopeId, activeOwnerId],
      );
      const accountId = accRes.rows[0]!.id;

      const catRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.categories (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'CANARY_CATEGORY_SECRET_445', 'expense'
         )
         RETURNING id::text AS id`,
        [personalWsId, sharedScopeId, activeOwnerId],
      );
      const categoryId = catRes.rows[0]!.id;

      await adminPool.query(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency,
           base_amount_minor, base_currency, payee, title, category_id
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           $4::uuid, '2026-12-21', -432199, 'PLN',
           -432199, 'PLN', 'CANARY_TX_PAYEE_CLINIC_772', 'CANARY_TX_TITLE_PRIVATE_883', $5::uuid
         )`,
        [personalWsId, sharedScopeId, activeOwnerId, accountId, categoryId],
      );

      await adminPool.query(
        `INSERT INTO public.portfolios (
           workspace_id, scope_id, owner_user_id, visibility,
           name, tax_wrapper, broker_name, currency
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'CANARY_PORTFOLIO_HOLDING_556', 'taxable', 'CANARY_BROKER_XYZ', 'PLN'
         )`,
        [personalWsId, sharedScopeId, activeOwnerId],
      );

      // Active document (123456 bytes) + Deleted document (999999 bytes - must be excluded!)
      await adminPool.query(
        `INSERT INTO public.documents (
           workspace_id, scope_id, owner_user_id, visibility,
           status, original_filename, mime_type, storage_backend, storage_key,
           plain_size_bytes, cipher_size_bytes, uploaded_by_user_id,
           plain_sha256, wrapped_file_key, wrap_nonce, wrap_tag, content_nonce, content_tag
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'ready', 'CANARY_TAX_RETURN_2026_SECRET.pdf', 'application/pdf', 'disk', 'canary/secret/blob/key-667',
           100000, 123456, $3::uuid,
           decode(repeat('aa', 32), 'hex'), decode(repeat('bb', 32), 'hex'),
           decode(repeat('cc', 12), 'hex'), decode(repeat('dd', 16), 'hex'),
           decode(repeat('ee', 12), 'hex'), decode(repeat('ff', 16), 'hex')
         ), (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'deleted', 'CANARY_DELETED_DOC_SECRET.pdf', 'application/pdf', 'disk', 'canary/secret/deleted/key-999',
           900000, 999999, $3::uuid,
           NULL, NULL, NULL, NULL, NULL, NULL
         )`,
        [personalWsId, sharedScopeId, activeOwnerId],
      );
      await adminPool.query(
        `UPDATE public.documents
         SET deleted_at = '2026-12-22T00:00:00.000Z'
         WHERE original_filename = 'CANARY_DELETED_DOC_SECRET.pdf'`,
      );

      // ------------------------------------------------------------------
      // 2. Reject unsigned / wrong-key / tampered requests with 401
      // ------------------------------------------------------------------
      const unsignedOverview = await app.inject({
        method: "GET",
        url: "/api/v1/operator/overview",
      });
      expect(unsignedOverview.statusCode).toBe(401);

      const unsignedSettings = await app.inject({
        method: "PATCH",
        url: "/api/v1/operator/settings",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ maxAccounts: 200 }),
      });
      expect(unsignedSettings.statusCode).toBe(401);

      const unsignedAccounts = await app.inject({
        method: "GET",
        url: "/api/v1/operator/accounts",
      });
      expect(unsignedAccounts.statusCode).toBe(401);

      const rogueOverviewJws = signOperatorRequest({
        privateKey: rogueKey.privateKey,
        alg: "EdDSA",
        kid: "ops-ed-1",
        method: "GET",
        path: "/api/v1/operator/overview",
        rawBody: emptyBody,
        nowSec: FIXED_NOW_SEC,
      });
      const rogueRes = await app.inject({
        method: "GET",
        url: "/api/v1/operator/overview",
        headers: { authorization: `Bearer ${rogueOverviewJws}` },
      });
      expect(rogueRes.statusCode).toBe(401);

      // Query string tampering must fail with 401
      const signedAllAccountsJws = signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-ed-1",
        method: "GET",
        path: "/api/v1/operator/accounts?status=all",
        rawBody: emptyBody,
        nowSec: FIXED_NOW_SEC,
      });
      const tamperedQueryRes = await app.inject({
        method: "GET",
        url: "/api/v1/operator/accounts?status=active",
        headers: { authorization: `Bearer ${signedAllAccountsJws}` },
      });
      expect(tamperedQueryRes.statusCode).toBe(401);

      // ------------------------------------------------------------------
      // 3. Signed GET /api/v1/operator/overview (using secondary ES256 key, no Content-Type)
      // ------------------------------------------------------------------
      const overviewJws = signOperatorRequest({
        privateKey: esSecondary.privateKey,
        alg: "ES256",
        kid: "ops-es-2",
        method: "GET",
        path: "/api/v1/operator/overview",
        rawBody: emptyBody,
        nowSec: FIXED_NOW_SEC,
      });
      const overviewRes = await app.inject({
        method: "GET",
        url: "/api/v1/operator/overview",
        headers: { authorization: `Bearer ${overviewJws}` },
      });
      expect(overviewRes.statusCode).toBe(200);
      expect(overviewRes.headers["cache-control"]).toBe("no-store");
      const overview = overviewRes.json();
      expect(overview).toMatchObject({
        settings: {
          registrationMode: "open",
          maxAccounts: 150,
          defaultTrialDays: 90,
          defaultGraceDays: 60,
          defaultMaxOwnedWorkspaces: 3,
          defaultMaxMembers: "5",
          defaultMaxStorageBytes: "524288000",
        },
        counts: {
          verifiedOwnerAccounts: 5,
          activeAccounts: 1,
          expiringSoonAccounts: 1,
          expiredGraceAccounts: 1,
          pastGraceAccounts: 1,
          suspendedAccounts: 1,
          unverifiedPendingUsers: 1,
          updatesOptInCount: 1,
          totalStorageBytesUsed: "123456",
        },
        slots: {
          mode: "open",
          open: true,
          maxAccounts: 150,
          usedAccounts: 5,
          remainingSlots: 145,
        },
      });

      // ------------------------------------------------------------------
      // 4. Signed PATCH /api/v1/operator/settings reflects immediately
      //    in GET /api/v1/operator/overview and GET /api/v1/public/registration-status
      // ------------------------------------------------------------------
      const patchBodyRaw = JSON.stringify(
        {
          maxAccounts: 200,
          registrationMode: "closed",
        },
        null,
        2,
      );
      const patchJws = signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-ed-1",
        method: "PATCH",
        path: "/api/v1/operator/settings",
        rawBody: new TextEncoder().encode(patchBodyRaw),
        nowSec: FIXED_NOW_SEC,
      });
      const patchRes = await app.inject({
        method: "PATCH",
        url: "/api/v1/operator/settings",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${patchJws}`,
        },
        payload: patchBodyRaw,
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.headers["cache-control"]).toBe("no-store");
      expect(patchRes.json()).toMatchObject({
        settings: {
          registrationMode: "closed",
          maxAccounts: 200,
          defaultTrialDays: 90,
          defaultGraceDays: 60,
          defaultMaxOwnedWorkspaces: 3,
          defaultMaxMembers: "5",
          defaultMaxStorageBytes: "524288000",
        },
        slots: {
          mode: "closed",
          open: false,
          maxAccounts: 200,
          usedAccounts: 5,
          remainingSlots: 195,
        },
      });

      // Immediately visible in GET /api/v1/operator/overview
      const overviewAfterPatchJws = signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-ed-1",
        method: "GET",
        path: "/api/v1/operator/overview",
        rawBody: emptyBody,
        nowSec: FIXED_NOW_SEC,
      });
      const overviewAfterPatchRes = await app.inject({
        method: "GET",
        url: "/api/v1/operator/overview",
        headers: { authorization: `Bearer ${overviewAfterPatchJws}` },
      });
      expect(overviewAfterPatchRes.statusCode).toBe(200);
      expect(overviewAfterPatchRes.json().settings).toMatchObject({
        registrationMode: "closed",
        maxAccounts: 200,
      });
      expect(overviewAfterPatchRes.json().slots).toMatchObject({
        mode: "closed",
        open: false,
        maxAccounts: 200,
        usedAccounts: 5,
        remainingSlots: 195,
      });

      // Immediately visible in GET /api/v1/public/registration-status (exact spec contract: I5)
      const publicRegRes = await app.inject({
        method: "GET",
        url: "/api/v1/public/registration-status",
      });
      expect(publicRegRes.statusCode).toBe(200);
      expect(publicRegRes.headers["cache-control"]).toBe("public, max-age=30");
      expect(publicRegRes.json()).toEqual({
        open: false,
        maxAccounts: 200,
        usedAccounts: 5,
        remainingAccounts: 195,
      });

      // Allow setting nullable limits back to null without clearing unspecified fields
      const nullPatchRaw = JSON.stringify({
        maxAccounts: null,
        defaultMaxStorageBytes: null,
      });
      const nullPatchJws = signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-ed-1",
        method: "PATCH",
        path: "/api/v1/operator/settings",
        rawBody: new TextEncoder().encode(nullPatchRaw),
        nowSec: FIXED_NOW_SEC,
      });
      const nullPatchRes = await app.inject({
        method: "PATCH",
        url: "/api/v1/operator/settings",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${nullPatchJws}`,
        },
        payload: nullPatchRaw,
      });
      expect(nullPatchRes.statusCode).toBe(200);
      expect(nullPatchRes.json()).toMatchObject({
        settings: {
          registrationMode: "closed",
          maxAccounts: null,
          defaultTrialDays: 90,
          defaultMaxStorageBytes: null,
        },
        slots: {
          mode: "closed",
          open: false,
          maxAccounts: null,
          usedAccounts: 5,
          remainingSlots: null,
        },
      });

      // I7: Restart seeding MUST NOT revert operator-cleared null settings!
      await seedOperatorRuntimeSettings(
        { maxAccounts: 150, defaultMaxStorageBytes: 524_288_000n },
        bootstrapPool,
      );
      const afterRestartSeedJws = signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-ed-1",
        method: "GET",
        path: "/api/v1/operator/overview",
        rawBody: emptyBody,
        nowSec: FIXED_NOW_SEC,
      });
      const afterRestartSeedRes = await app.inject({
        method: "GET",
        url: "/api/v1/operator/overview",
        headers: { authorization: `Bearer ${afterRestartSeedJws}` },
      });
      expect(afterRestartSeedRes.statusCode).toBe(200);
      expect(afterRestartSeedRes.json().settings.maxAccounts).toBeNull();
      expect(
        afterRestartSeedRes.json().settings.defaultMaxStorageBytes,
      ).toBeNull();

      // I1: Internal-network CIDR boundary enforced BEFORE JWS verification
      const externalIpOverviewRes = await app.inject({
        method: "GET",
        url: "/api/v1/operator/overview",
        remoteAddress: "203.0.113.10",
      });
      expect(externalIpOverviewRes.statusCode).toBe(403);
      expect(externalIpOverviewRes.json()).toMatchObject({
        code: "OPERATOR_NETWORK_FORBIDDEN",
      });

      const externalIpHookRes = await app.inject({
        method: "POST",
        url: "/api/v1/hooks/entitlements",
        remoteAddress: "203.0.113.10",
        headers: { "content-type": "application/json" },
        payload: "{}",
      });
      expect(externalIpHookRes.statusCode).toBe(403);
      expect(externalIpHookRes.json()).toMatchObject({
        code: "OPERATOR_NETWORK_FORBIDDEN",
      });

      const forwardedHeaderRes = await app.inject({
        method: "GET",
        url: "/api/v1/operator/overview",
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": "203.0.113.10" },
      });
      expect(forwardedHeaderRes.statusCode).toBe(403);
      expect(forwardedHeaderRes.json()).toMatchObject({
        code: "OPERATOR_NETWORK_FORBIDDEN",
      });

      const forwardedHookRes = await app.inject({
        method: "POST",
        url: "/api/v1/hooks/entitlements",
        remoteAddress: "127.0.0.1",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.10",
        },
        payload: "{}",
      });
      expect(forwardedHookRes.statusCode).toBe(403);
      expect(forwardedHookRes.json()).toMatchObject({
        code: "OPERATOR_NETWORK_FORBIDDEN",
      });

      // Invalid / overflow settings payloads must return 400 (never 500)
      const invalidSettingsPayloads = [
        {},
        { maxAccounts: -1 },
        { maxAccounts: 2_147_483_648 }, // int4 overflow
        { defaultTrialDays: 0 },
        { defaultGraceDays: -5 },
        { defaultMaxOwnedWorkspaces: 0 },
        { defaultMaxMembers: 0 },
        { defaultMaxStorageBytes: "9223372036854775808" }, // int8 overflow
        { registrationMode: "paused" },
        { unknownField: true },
      ];
      for (const badPayload of invalidSettingsPayloads) {
        const raw = JSON.stringify(badPayload);
        const jws = signOperatorRequest({
          privateKey: edPrimary.privateKey,
          alg: "EdDSA",
          kid: "ops-ed-1",
          method: "PATCH",
          path: "/api/v1/operator/settings",
          rawBody: new TextEncoder().encode(raw),
          nowSec: FIXED_NOW_SEC,
        });
        const badRes = await app.inject({
          method: "PATCH",
          url: "/api/v1/operator/settings",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jws}`,
          },
          payload: raw,
        });
        expect(
          badRes.statusCode,
          `Expected 400 for invalid settings payload ${raw}`,
        ).toBe(400);
      }

      // ------------------------------------------------------------------
      // 5. Signed GET /api/v1/operator/accounts: filtering, LIKE escaping,
      //    pagination, and ZERO financial data leakage
      // ------------------------------------------------------------------
      const callAccounts = async (query: string) => {
        const url = query
          ? `/api/v1/operator/accounts?${query}`
          : "/api/v1/operator/accounts";
        const jws = signOperatorRequest({
          privateKey: edPrimary.privateKey,
          alg: "EdDSA",
          kid: "ops-ed-1",
          method: "GET",
          path: url,
          rawBody: emptyBody,
          nowSec: FIXED_NOW_SEC,
        });
        return await app.inject({
          method: "GET",
          url,
          headers: { authorization: `Bearer ${jws}` },
        });
      };

      const allAccountsRes = await callAccounts("");
      expect(allAccountsRes.statusCode).toBe(200);
      expect(allAccountsRes.headers["cache-control"]).toBe("no-store");
      const allAccountsBody = allAccountsRes.json();
      expect(allAccountsBody.total).toBe(5);
      expect(allAccountsBody.limit).toBe(50);
      expect(allAccountsBody.offset).toBe(0);
      expect(allAccountsBody.accounts).toHaveLength(5);

      const activeRow = allAccountsBody.accounts.find(
        (a: { userId: string }) => a.userId === activeOwnerId,
      );
      expect(activeRow).toEqual({
        userId: activeOwnerId,
        email: "active.owner@example.com",
        name: "Anna Kowalska",
        emailVerified: true,
        createdAt: "2026-12-20T10:00:00.000Z",
        signupLocale: "pl",
        termsVersion: "2026-12-28",
        termsAcceptedAt: "2026-12-20T10:00:00.000Z",
        updatesOptIn: true,
        updatesOptInAt: "2026-12-20T10:00:00.000Z",
        ownedWorkspaceCount: 2,
        totalMembers: 2,
        storageBytesUsed: "123456",
        effectiveStatus: "active",
        grant: {
          planCode: "trial",
          status: "active",
          revision: "2",
          expiresAt: "2027-02-26T12:00:00.000Z",
          graceUntil: "2027-04-27T12:00:00.000Z",
          maxOwnedWorkspaces: 3,
          maxMembersPerWorkspace: "5",
          maxConnections: null,
          maxStorageBytes: "524288000",
          expiryNotice14dSentAt: null,
          purgeNotice30dSentAt: null,
          purgeNotice7dSentAt: null,
          updatedAt: "2026-12-20T10:00:00.000Z",
        },
      });

      // Invited member and unverified pending user must NEVER appear in accounts list
      const returnedUserIds = allAccountsBody.accounts.map(
        (a: { userId: string }) => a.userId,
      );
      expect(returnedUserIds).not.toContain(invitedMemberId);

      // Status filters map 1-to-1 with every effectiveStatus
      for (const [status, expectedId] of [
        ["active", activeOwnerId],
        ["expiring_soon", expiringSoonId],
        ["expired", expiredGraceId],
        ["past_grace", pastGraceId],
        ["suspended", suspendedId],
      ] as const) {
        const res = await callAccounts(`status=${status}`);
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.total).toBe(1);
        expect(body.accounts).toHaveLength(1);
        expect(body.accounts[0].userId).toBe(expectedId);
        expect(body.accounts[0].effectiveStatus).toBe(status);
      }

      // updatesOptIn filter (for Brevo mailing sync)
      const optInTrueRes = await callAccounts("updatesOptIn=true");
      expect(optInTrueRes.statusCode).toBe(200);
      expect(optInTrueRes.json().total).toBe(1);
      expect(optInTrueRes.json().accounts[0].userId).toBe(activeOwnerId);

      const optInFalseRes = await callAccounts("updatesOptIn=false");
      expect(optInFalseRes.statusCode).toBe(200);
      expect(optInFalseRes.json().total).toBe(4);

      // Search with escaped SQL LIKE wildcards (%, _, \) must match strictly literally
      const wildcardSearchRes = await callAccounts(
        `search=${encodeURIComponent("100%\\user")}`,
      );
      expect(wildcardSearchRes.statusCode).toBe(200);
      expect(wildcardSearchRes.json().total).toBe(1);
      expect(wildcardSearchRes.json().accounts[0].userId).toBe(suspendedId);

      const barePercentRes = await callAccounts(
        `search=${encodeURIComponent("%")}`,
      );
      expect(barePercentRes.statusCode).toBe(200);
      expect(barePercentRes.json().total).toBe(1);
      expect(barePercentRes.json().accounts[0].userId).toBe(suspendedId);

      // Pagination: limit & offset (including offset past end)
      const page1 = await callAccounts("limit=2&offset=0");
      expect(page1.statusCode).toBe(200);
      expect(page1.json().total).toBe(5);
      expect(page1.json().limit).toBe(2);
      expect(page1.json().offset).toBe(0);
      expect(page1.json().accounts).toHaveLength(2);

      const pagePastEnd = await callAccounts("limit=2&offset=10");
      expect(pagePastEnd.statusCode).toBe(200);
      expect(pagePastEnd.json().total).toBe(5);
      expect(pagePastEnd.json().accounts).toHaveLength(0);

      // Empty known query params fall back to defaults cleanly
      const emptyParamsRes = await callAccounts(
        "status=&search=&updatesOptIn=&limit=&offset=",
      );
      expect(emptyParamsRes.statusCode).toBe(200);
      expect(emptyParamsRes.json().total).toBe(5);

      // Invalid query params return 400
      for (const badQuery of [
        "status=unknown",
        "limit=0",
        "limit=201",
        "offset=-1",
        "offset=2147483648",
        "updatesOptIn=maybe",
        "unknownParam=",
      ]) {
        const badRes = await callAccounts(badQuery);
        expect(
          badRes.statusCode,
          `Expected 400 for invalid query "${badQuery}"`,
        ).toBe(400);
      }

      // ------------------------------------------------------------------
      // 6. Strict Zero Financial Data Privacy Boundary
      // ------------------------------------------------------------------
      const serializedResponses = JSON.stringify({
        overview: overviewRes.json(),
        overviewAfterPatch: overviewAfterPatchRes.json(),
        accounts: allAccountsBody,
      });

      const forbiddenCanaries = [
        "CANARY_SECRET_ACCOUNT_NAME_991",
        "987654321",
        "CANARY_CATEGORY_SECRET_445",
        "CANARY_TX_PAYEE_CLINIC_772",
        "CANARY_TX_TITLE_PRIVATE_883",
        "432199",
        "CANARY_PORTFOLIO_HOLDING_556",
        "CANARY_BROKER_XYZ",
        "CANARY_HOUSEHOLD_WS_NAME",
        "CANARY_TAX_RETURN_2026_SECRET.pdf",
        "canary/secret/blob/key-667",
        "CANARY_DELETED_DOC_SECRET.pdf",
        "999999",
      ];
      for (const canary of forbiddenCanaries) {
        expect(
          serializedResponses,
          `Operator API leaked forbidden financial/document canary: ${canary}`,
        ).not.toContain(canary);
      }

      // Verify SQL helper definitions in app_bootstrap never reference forbidden financial tables/columns
      const procRes = await adminPool.query<{
        proname: string;
        prosrc: string;
      }>(
        `SELECT p.proname, p.prosrc
         FROM pg_catalog.pg_proc AS p
         JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
         WHERE n.nspname = 'app_bootstrap'
           AND p.proname IN (
             'compute_effective_grant_status',
             'get_operator_overview',
             'update_operator_runtime_settings',
             'count_operator_accounts',
             'list_operator_accounts'
           )`,
      );
      expect(procRes.rows).toHaveLength(5);
      const forbiddenSqlTokens = [
        "public.accounts",
        "public.transactions",
        "public.holdings",
        "public.debts",
        "public.categories",
        "public.portfolios",
        "public.trades",
        "original_filename",
        "storage_key",
        "amount_minor",
        "balance_minor",
      ];
      for (const fn of procRes.rows) {
        const lowerSrc = fn.prosrc.toLowerCase();
        for (const token of forbiddenSqlTokens) {
          expect(
            lowerSrc,
            `app_bootstrap.${fn.proname} must never reference ${token}`,
          ).not.toContain(token);
        }
      }
    } finally {
      await app.close();
    }
  });

  it("I1 CIDR fail-closed parser rejects malformed/empty-prefix CIDRs and never matches external IPs", () => {
    const malformedCidrs = [
      "127.0.0.1/",
      "127.0.0.1/ ",
      "127.0.0.1/0",
      "127.0.0.1/0 ",
      "127.0.0.1/24 ",
      " 127.0.0.1/24",
      "::1/",
      "::1/ ",
      "::1/0",
      "::1/0 ",
      "127.0.0.1/33",
      "::1/129",
      "127.0.0.1/-1",
      "127.0.0.1/08",
      "127.0.0.1/+8",
      "127.0.0.1 /24",
      "127.0.0.1/ 24",
      "not-an-ip/24",
      "127.0.0.1/8/8",
      "/24",
    ];
    for (const bad of malformedCidrs) {
      expect(
        () => buildOperatorAllowedNetworkBlockList(bad),
        `Expected malformed CIDR "${bad}" to throw`,
      ).toThrow();
    }
    expect(() =>
      buildOperatorAllowedNetworkBlockList(["127.0.0.1/24 "]),
    ).toThrow();
    expect(() =>
      buildOperatorAllowedNetworkBlockList([" 127.0.0.1/24"]),
    ).toThrow();

    const validList = buildOperatorAllowedNetworkBlockList(
      "127.0.0.0/8,::1/128,10.0.0.0/8",
    );
    expect(validList.check("127.0.0.1", "ipv4")).toBe(true);
    expect(validList.check("::1", "ipv6")).toBe(true);
    expect(validList.check("10.20.30.40", "ipv4")).toBe(true);
    expect(validList.check("203.0.113.10", "ipv4")).toBe(false);
    expect(validList.check("2001:db8::1", "ipv6")).toBe(false);
  });
});
