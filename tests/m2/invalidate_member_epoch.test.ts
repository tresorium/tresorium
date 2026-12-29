import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import { resolveMembershipWithEpoch } from "../../apps/api/src/bootstrap.js";
import {
  acceptInvite,
  assertActiveMembershipEpoch,
  changeRole,
  createHouseholdWorkspace,
  invite,
  revokeInvite,
  runWithMembershipEpoch,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, rotateScopeDek } from "../../apps/api/src/vault.js";
import {
  ConflictError,
  type Ctx,
  ForbiddenError,
  type Scope,
} from "../../packages/core/src/types.js";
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
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

describe("M2-01 · Członkowie, zaproszenia i unieważnianie epoki (invalidate_member_epoch)", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let workerPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let keyring: ReturnType<typeof createKeyring>;
  const origin = "http://localhost:3201";

  interface TestUser {
    readonly userId: string;
    readonly email: string;
    readonly password: string;
    readonly personalWorkspaceId: string;
    readonly cookieJar: Map<string, string>;
    readonly csrfToken: string;
  }

  async function signUpUser(
    name: string,
    options: { readonly verified?: boolean } = {},
  ): Promise<TestUser> {
    const email = `hh-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `Household!-${crypto.randomBytes(6).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin,
        "content-type": "application/json",
      },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const cookieJar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    if (options.verified ?? true) {
      await authPool.query(
        'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
        [userId],
      );
    } else {
      await authPool.query(
        'UPDATE auth."user" SET "emailVerified" = false WHERE id = $1::uuid',
        [userId],
      );
    }

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(cookieJar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      cookieJar.set(k, v);
    }
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: toCookieHeader(cookieJar) },
    });
    expect(prefsRes.statusCode).toBe(200);
    const personalWorkspaceId = prefsRes.json().workspaceId as string;

    return {
      userId,
      email,
      password,
      personalWorkspaceId,
      cookieJar,
      csrfToken,
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const workerUrl = await db.createRestrictedLoginUrl(["tresorium_worker"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    workerPool = db.createPool(workerUrl);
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
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("enforces owner-only hashed 48h email-bound invites, single-use verified acceptance, and rejects wrong email, unverified email, expired, revoked, and replay with 403", async () => {
    const ownerA = await signUpUser("Owner Alpha", { verified: true });
    const unverifiedB = await signUpUser("Member Beta", { verified: false });
    const wrongUserC = await signUpUser("Wrong Gamma", { verified: true });

    // 1. Inviting into a personal-locked workspace is strictly rejected (403)
    const personalCtx: Ctx = {
      workspace_id: ownerA.personalWorkspaceId,
      user_id: ownerA.userId,
      role: "owner",
    };
    await expect(
      invite(personalCtx, unverifiedB.email, "member", {
        pool: appPool,
        auditDb: auditPool,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    // 2. Owner A creates a household workspace cleanly
    const createdHousehold = await createHouseholdWorkspace(
      ownerA.userId,
      { name: "Dom Alpha", baseCurrency: "PLN", timezone: "Europe/Warsaw", country: "PL" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const householdId = createdHousehold.workspace.id;
    const ownerCtx: Ctx = createdHousehold.ctx;
    expect(createdHousehold.workspace.kind).toBe("household");
    expect(ownerCtx.role).toBe("owner");

    // 3. Owner creates an invite for B (mixed case + whitespace normalized)
    const token = await invite(
      ownerCtx,
      `  ${unverifiedB.email.toUpperCase()}  `,
      "member",
      { pool: appPool, auditDb: auditPool },
    );
    expect(typeof token).toBe("string");
    expect(token.length).toBeGreaterThanOrEqual(32);

    // Verify DB stores ONLY SHA-256 hash (never plaintext token) & TTL is 48h
    const inviteRows = await adminPool.query<{
      id: string;
      email: string;
      role: string;
      token_hash: string;
      ttl_seconds: string;
    }>(
      `SELECT id, email, role, token_hash,
              EXTRACT(EPOCH FROM (expires_at - created_at))::text AS ttl_seconds
       FROM public.workspace_invites
       WHERE workspace_id = $1::uuid`,
      [householdId],
    );
    expect(inviteRows.rows).toHaveLength(1);
    const dbInvite = inviteRows.rows[0]!;
    expect(dbInvite.email).toBe(unverifiedB.email.toLowerCase());
    expect(dbInvite.role).toBe("member");
    expect(dbInvite.token_hash).toBe(sha256Hex(token));
    expect(dbInvite.token_hash).not.toBe(token);
    expect(Number(dbInvite.ttl_seconds)).toBeCloseTo(48 * 3600, -1);

    // 4. Unverified email -> 403 Forbidden (invite remains unconsumed!)
    await expect(
      acceptInvite(unverifiedB.userId, token, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "EMAIL_NOT_VERIFIED" });

    // 5. Wrong email (verified user C) -> 403 Forbidden (invite remains unconsumed!)
    await expect(
      acceptInvite(wrongUserC.userId, token, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "EMAIL_MISMATCH" });

    // 6. Verify B's email -> accept succeeds ONCE; concurrent + sequential replay -> 403!
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [unverifiedB.userId],
    );

    const [attempt1, attempt2] = await Promise.allSettled([
      acceptInvite(unverifiedB.userId, token, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
      acceptInvite(unverifiedB.userId, token, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
    ]);

    const fulfilled = [attempt1, attempt2].filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof acceptInvite>>> =>
        r.status === "fulfilled",
    );
    const rejected = [attempt1, attempt2].filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(fulfilled[0]!.value.workspaceId).toBe(householdId);
    expect(fulfilled[0]!.value.role).toBe("member");
    expect(rejected[0]!.reason).toMatchObject({ statusCode: 403 });

    // Sequential replay -> 403 Forbidden
    await expect(
      acceptInvite(unverifiedB.userId, token, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    // 7. Non-owner (member B) CANNOT create invites -> 403 Forbidden
    const memberCtx: Ctx = {
      workspace_id: householdId,
      user_id: unverifiedB.userId,
      role: "member",
    };
    await expect(
      invite(memberCtx, wrongUserC.email, "viewer", {
        pool: appPool,
        auditDb: auditPool,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const nonOwnerHttpInvite = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin,
        cookie: toCookieHeader(unverifiedB.cookieJar),
        "x-csrf-token": unverifiedB.csrfToken,
        "x-workspace-id": householdId,
        "content-type": "application/json",
      },
      payload: { email: wrongUserC.email, role: "viewer" },
    });
    expect(nonOwnerHttpInvite.statusCode).toBe(403);

    // 8. Owner lists invites via HTTP -> never exposes token_hash or plaintext token
    const listInvitesRes = await app.inject({
      method: "GET",
      url: "/api/v1/household/invites",
      headers: {
        cookie: toCookieHeader(ownerA.cookieJar),
        "x-workspace-id": householdId,
      },
    });
    expect(listInvitesRes.statusCode).toBe(200);
    const listInvitesBody = listInvitesRes.body;
    expect(listInvitesBody).not.toContain(token);
    expect(listInvitesBody).not.toContain(sha256Hex(token));
    expect(listInvitesRes.json().invites).toHaveLength(1);
    expect(listInvitesRes.json().invites[0].status).toBe("accepted");

    // Non-owner cannot list invites -> 403
    const nonOwnerListInvites = await app.inject({
      method: "GET",
      url: "/api/v1/household/invites",
      headers: {
        cookie: toCookieHeader(unverifiedB.cookieJar),
        "x-workspace-id": householdId,
      },
    });
    expect(nonOwnerListInvites.statusCode).toBe(403);
  });

  it("rejects expired and revoked invites with 403 and protects workspace_invites immutability", async () => {
    const owner = await signUpUser("Owner Expiry", { verified: true });
    const invitee = await signUpUser("Invitee Expiry", { verified: true });

    const created = await createHouseholdWorkspace(
      owner.userId,
      { name: "Dom Expiry" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const ownerCtx = created.ctx;

    // 1. Short-TTL expired invite (1 second TTL, wait until expired)
    const shortToken = await invite(ownerCtx, invitee.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
      ttlSeconds: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 1150));

    await expect(
      acceptInvite(invitee.userId, shortToken, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "INVITE_EXPIRED" });

    // 2. Revoked invite -> 403
    const revokableToken = await invite(ownerCtx, invitee.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const revRow = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.workspace_invites WHERE token_hash = $1::text",
      [sha256Hex(revokableToken)],
    );

    // Immutability check: cannot tamper token_hash or email on an existing invite
    await expect(
      adminPool.query(
        "UPDATE public.workspace_invites SET email = 'attacker@tresorium.test' WHERE id = $1::uuid",
        [revRow.rows[0]!.id],
      ),
    ).rejects.toMatchObject({ code: "22023" });

    await revokeInvite(ownerCtx, revRow.rows[0]!.id, {
      pool: appPool,
      auditDb: auditPool,
    });

    await expect(
      acceptInvite(invitee.userId, revokableToken, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "INVITE_REVOKED" });
  });

  it("invalidates B's epoch on removal: rejects old session (403), enforces jobWrites === 0 for stale-epoch jobs (even after re-invite), and preserves personalRows & private DEK untouched", async () => {
    const ownerA = await signUpUser("Owner Vault", { verified: true });
    const userB = await signUpUser("Member Vault", { verified: true });

    // Create household via HTTP POST /api/v1/workspaces
    const createWsRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin,
        cookie: toCookieHeader(ownerA.cookieJar),
        "x-csrf-token": ownerA.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        name: "Rodzina Vault",
        kind: "household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
    });
    expect(createWsRes.statusCode).toBe(201);
    const householdId = createWsRes.json().workspace.id as string;

    // Owner invites B via HTTP POST /api/v1/household/invites
    const createInvRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin,
        cookie: toCookieHeader(ownerA.cookieJar),
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": householdId,
        "content-type": "application/json",
      },
      payload: { email: userB.email, role: "member" },
    });
    expect(createInvRes.statusCode).toBe(201);
    const inviteToken = createInvRes.json().token as string;
    expect(inviteToken).toBeTruthy();

    // B accepts invite via HTTP POST /api/v1/household/invites/accept
    const acceptRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin,
        cookie: toCookieHeader(userB.cookieJar),
        "x-csrf-token": userB.csrfToken,
        "content-type": "application/json",
      },
      payload: { token: inviteToken },
    });
    expect(acceptRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(acceptRes.headers["set-cookie"])) {
      userB.cookieJar.set(k, v);
    }

    const ownerCtx: Ctx = {
      workspace_id: householdId,
      user_id: ownerA.userId,
      role: "owner",
    };

    const resolvedB = await resolveMembershipWithEpoch(
      userB.userId,
      householdId,
      bootstrapPool,
    );
    const userBCtx = resolvedB.ctx;
    const oldEpoch = resolvedB.epoch;
    expect(userBCtx.role).toBe("member");
    expect(oldEpoch).toBe(1n);

    // Owner creates a shared account so the background job has a valid target account
    const sharedAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: toCookieHeader(ownerA.cookieJar),
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": householdId,
        "idempotency-key": "m2-01-shared-acc",
        "content-type": "application/json",
      },
      payload: {
        name: "Shared Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(sharedAccRes.statusCode).toBe(201);
    const sharedAcc = sharedAccRes.json().account as {
      id: string;
      scopeId: string;
      ownerUserId: string;
    };

    // B creates PRIVATE account + PRIVATE transaction + PRIVATE DEK in the household workspace
    const bPrivAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: toCookieHeader(userB.cookieJar),
        "x-csrf-token": userB.csrfToken,
        "x-workspace-id": householdId,
        "idempotency-key": "m2-01-b-priv-acc",
        "content-type": "application/json",
      },
      payload: {
        name: "B Secret Savings",
        kind: "savings",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "77700",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(bPrivAccRes.statusCode).toBe(201);
    const bPrivAcc = bPrivAccRes.json().account as {
      id: string;
      scopeId: string;
      ownerUserId: string;
    };

    const bPrivTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: toCookieHeader(userB.cookieJar),
        "x-csrf-token": userB.csrfToken,
        "x-workspace-id": householdId,
        "idempotency-key": "m2-01-b-priv-tx",
        "content-type": "application/json",
      },
      payload: {
        accountId: bPrivAcc.id,
        bookedOn: "2026-04-01",
        amountMinor: "-4200",
        payee: "B Private Gift Shop",
        title: "Secret Surprise",
      },
    });
    expect(bPrivTxRes.statusCode).toBe(201);

    // Provision a private DEK for B's private scope in household workspace
    const bPrivateScope: Scope = {
      workspace_id: householdId,
      scope_id: bPrivAcc.scopeId,
      owner_user_id: userB.userId,
      visibility: "private",
    };
    await withScope(
      userBCtx,
      async (tx) => {
        await rotateScopeDek(tx, bPrivateScope, { keyring });
      },
      { pool: appPool },
    );

    // B also mints a household-bound PAT
    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin,
        cookie: toCookieHeader(userB.cookieJar),
        "x-csrf-token": userB.csrfToken,
        "x-workspace-id": householdId,
        "content-type": "application/json",
      },
      payload: {
        name: "B Household CLI PAT",
        scopes: ["read:accounts", "write:transactions"],
        expiresInDays: 7,
      },
    });
    expect(patRes.statusCode).toBe(201);
    const bHouseholdPat = patRes.json().token as string;

    // B creates a personal account in B's personal workspace too
    const bPersonalAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: toCookieHeader(userB.cookieJar),
        "x-csrf-token": userB.csrfToken,
        "x-workspace-id": userB.personalWorkspaceId,
        "idempotency-key": "m2-01-b-personal-acc",
        "content-type": "application/json",
      },
      payload: {
        name: "B Personal Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "12345",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(bPersonalAccRes.statusCode).toBe(201);

    // Snapshot ALL of B's personal & private rows + private DEK BEFORE removal
    const snapshotPersonalRows = async () => {
      const [accounts, txs, scopes, keys] = await Promise.all([
        adminPool.query(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility, name, opening_balance_minor::text
           FROM public.accounts
           WHERE owner_user_id = $1::uuid AND visibility = 'private'
           ORDER BY id ASC`,
          [userB.userId],
        ),
        adminPool.query(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility, amount_minor::text, payee, title
           FROM public.transactions
           WHERE owner_user_id = $1::uuid AND visibility = 'private'
           ORDER BY id ASC`,
          [userB.userId],
        ),
        adminPool.query(
          `SELECT id, workspace_id, owner_user_id, visibility
           FROM public.scopes
           WHERE owner_user_id = $1::uuid AND visibility = 'private'
           ORDER BY id ASC`,
          [userB.userId],
        ),
        adminPool.query(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility, dek_version, kek_version,
                  encode(wrapped_dek, 'hex') AS wrapped_dek_hex, status
           FROM public.key_versions
           WHERE owner_user_id = $1::uuid AND visibility = 'private'
           ORDER BY id ASC`,
          [userB.userId],
        ),
      ]);
      return {
        accounts: accounts.rows,
        transactions: txs.rows,
        scopes: scopes.rows,
        keyVersions: keys.rows,
      };
    };

    const before = await snapshotPersonalRows();
    expect(before.accounts.length).toBe(2);
    expect(before.transactions.length).toBe(1);
    expect(before.keyVersions.length).toBe(1);

    // Also create a pending invite targeting B so we verify changeRole revokes pending invites too
    const pendingForB = await invite(ownerCtx, userB.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });

    // Simulate an in-flight background job that captured (userBCtx, oldEpoch) BEFORE removal
    let jobWrites = 0;
    const executeInFlightJob = async () => {
      await runWithMembershipEpoch(
        userBCtx,
        oldEpoch,
        async (tx) => {
          const ins = await tx.client.query<{ id: string }>(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               base_amount_minor, base_currency, payee, title
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, '2026-04-02', -500, 'PLN',
               -500, 'PLN', 'Stale Job Payee', 'Should Never Commit'
             )
             RETURNING id`,
            [
              householdId,
              sharedAcc.scopeId,
              sharedAcc.ownerUserId,
              sharedAcc.id,
            ],
          );
          jobWrites += ins.rowCount ?? 0;
        },
        { pool: workerPool, role: "tresorium_worker", bootstrapDb: bootstrapPool },
      );
    };

    // REMOVE B via changeRole(ownerCtx, userB.userId, null)
    await changeRole(ownerCtx, userB.userId, null, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    // 1. Verify membership is revoked and epoch incremented
    const memRow = await adminPool.query<{ status: string; epoch: string }>(
      `SELECT status, epoch::text AS epoch
       FROM public.memberships
       WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
      [householdId, userB.userId],
    );
    expect(memRow.rows[0]).toEqual({ status: "revoked", epoch: "2" });

    // 2. Pending invite for B was revoked
    await expect(
      acceptInvite(userB.userId, pendingForB, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "INVITE_REVOKED" });

    // 3. B's old browser session targeting household (via header AND via workspace cookie) -> 403!
    const oldSessionHeaderRes = await app.inject({
      method: "GET",
      url: "/api/v1/accounts",
      headers: {
        cookie: toCookieHeader(userB.cookieJar),
        "x-workspace-id": householdId,
      },
    });
    expect(oldSessionHeaderRes.statusCode).toBe(403);

    const oldSessionCookieRes = await app.inject({
      method: "GET",
      url: "/api/v1/accounts",
      headers: {
        cookie: toCookieHeader(userB.cookieJar),
      },
    });
    expect(oldSessionCookieRes.statusCode).toBe(403);

    // 4. B's household-bound PAT was revoked -> 401!
    const oldPatRes = await app.inject({
      method: "GET",
      url: "/api/v1/accounts",
      headers: {
        authorization: `Bearer ${bHouseholdPat}`,
      },
    });
    expect(oldPatRes.statusCode).toBe(401);

    // 5. B's in-flight background job with oldEpoch executes 0 writes!
    await expect(executeInFlightJob()).rejects.toBeInstanceOf(ForbiddenError);
    expect(jobWrites).toBe(0);

    const staleTxCheck = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.transactions WHERE payee = 'Stale Job Payee'",
    );
    expect(Number(staleTxCheck.rows[0]?.cnt)).toBe(0);

    // 6. B's personal/private rows & private DEK are 100% untouched (neither deleted nor transferred to owner!)
    const personalRows = await snapshotPersonalRows();
    expect(personalRows).toEqual(before);

    // 7. Owner CANNOT read B's private rows, private scope, or private DEK!
    const ownerVisiblePriv = await withScope(
      ownerCtx,
      async (tx) => {
        const acc = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.accounts WHERE id = $1::uuid",
          [bPrivAcc.id],
        );
        const txs = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.transactions WHERE payee = 'B Private Gift Shop'",
        );
        const keys = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.key_versions WHERE owner_user_id = $1::uuid AND visibility = 'private'",
          [userB.userId],
        );
        return {
          accounts: acc.rows.length,
          transactions: txs.rows.length,
          keys: keys.rows.length,
        };
      },
      { pool: appPool },
    );
    expect(ownerVisiblePriv).toEqual({ accounts: 0, transactions: 0, keys: 0 });

    // 8. B's OWN Personal workspace STILL works with B's session!
    const bPersonalStillWorks = await app.inject({
      method: "GET",
      url: "/api/v1/accounts",
      headers: {
        cookie: toCookieHeader(userB.cookieJar),
        "x-workspace-id": userB.personalWorkspaceId,
      },
    });
    expect(bPersonalStillWorks.statusCode).toBe(200);
    expect(bPersonalStillWorks.json().accounts).toHaveLength(1);

    // 9. Even if Owner re-invites B (same role 'member', epoch bumps 2 -> 3),
    //    B's old in-flight job carrying oldEpoch=1n STILL fails with 0 writes!
    const reinviteToken = await invite(ownerCtx, userB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const reaccepted = await acceptInvite(userB.userId, reinviteToken, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    expect(reaccepted.epoch).toBe(3n);

    await expect(
      assertActiveMembershipEpoch(userBCtx, oldEpoch, bootstrapPool),
    ).rejects.toMatchObject({ statusCode: 403, code: "MEMBERSHIP_EPOCH_CHANGED" });

    await expect(executeInFlightJob()).rejects.toBeInstanceOf(ForbiddenError);
    expect(jobWrites).toBe(0);

    // And a stale X-Workspace-Epoch header on HTTP is also rejected (403)!
    const staleHeaderRes = await app.inject({
      method: "GET",
      url: "/api/v1/accounts",
      headers: {
        cookie: toCookieHeader(userB.cookieJar),
        "x-workspace-id": householdId,
        "x-workspace-epoch": oldEpoch.toString(),
      },
    });
    expect(staleHeaderRes.statusCode).toBe(403);
  });

  it("rolls back a mid-transaction worker write (jobWrites === 0) if changeRole bumps epoch before COMMIT", async () => {
    const owner = await signUpUser("Owner MidTx", { verified: true });
    const member = await signUpUser("Member MidTx", { verified: true });

    const created = await createHouseholdWorkspace(
      owner.userId,
      { name: "Dom MidTx" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const householdId = created.workspace.id;
    const ownerCtx = created.ctx;

    const tok = await invite(ownerCtx, member.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accepted = await acceptInvite(member.userId, tok, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const memberCtx: Ctx = {
      workspace_id: householdId,
      user_id: member.userId,
      role: "member",
    };

    const sharedAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "idempotency-key": "m2-01-midtx-acc",
        "content-type": "application/json",
      },
      payload: {
        name: "MidTx Shared",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "5000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(sharedAccRes.statusCode).toBe(201);
    const sharedAcc = sharedAccRes.json().account as {
      id: string;
      scopeId: string;
      ownerUserId: string;
    };

    // Start a worker transaction with expectedEpoch, insert a row, then revoke member BEFORE COMMIT!
    await expect(
      runWithMembershipEpoch(
        memberCtx,
        accepted.epoch,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               base_amount_minor, base_currency, payee, title
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, '2026-04-03', -100, 'PLN',
               -100, 'PLN', 'MidTx Concurrent Revoke', 'Must Rollback'
             )`,
            [householdId, sharedAcc.scopeId, sharedAcc.ownerUserId, sharedAcc.id],
          );

          // Concurrent owner removal commits on separate bootstrap connection while worker tx is still open!
          await changeRole(ownerCtx, member.userId, null, {
            bootstrapDb: bootstrapPool,
            authPool,
            auditDb: auditPool,
          });
        },
        { pool: workerPool, role: "tresorium_worker", bootstrapDb: bootstrapPool },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "MEMBERSHIP_EPOCH_CHANGED" });

    const persisted = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.transactions WHERE payee = 'MidTx Concurrent Revoke'",
    );
    expect(Number(persisted.rows[0]?.cnt)).toBe(0);
  });

  it("serializes concurrent parallel owner leaves & demotions via workspace row lock so at least one active owner ALWAYS remains, and supports voluntary leave", async () => {
    const owner1 = await signUpUser("Owner One", { verified: true });
    const owner2 = await signUpUser("Owner Two", { verified: true });
    const member3 = await signUpUser("Member Three", { verified: true });

    const created = await createHouseholdWorkspace(
      owner1.userId,
      { name: "Dom Concurrent" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const householdId = created.workspace.id;
    const owner1Ctx = created.ctx;

    // Invite owner2 as owner and member3 as member
    const tok2 = await invite(owner1Ctx, owner2.email, "owner", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(owner2.userId, tok2, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const owner2Ctx: Ctx = {
      workspace_id: householdId,
      user_id: owner2.userId,
      role: "owner",
    };

    const tok3 = await invite(owner1Ctx, member3.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(member3.userId, tok3, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    // 1. Concurrent parallel voluntary leaves by BOTH owners -> strictly ONE succeeds, ONE fails 409!
    const [leave1, leave2] = await Promise.allSettled([
      changeRole(owner1Ctx, owner1.userId, null, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
      changeRole(owner2Ctx, owner2.userId, null, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
    ]);

    const leaveSucceeded = [leave1, leave2].filter(
      (r) => r.status === "fulfilled",
    );
    const leaveFailed = [leave1, leave2].filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(leaveSucceeded).toHaveLength(1);
    expect(leaveFailed).toHaveLength(1);
    expect(leaveFailed[0]!.reason).toBeInstanceOf(ConflictError);
    expect(leaveFailed[0]!.reason).toMatchObject({
      statusCode: 409,
      code: "LAST_OWNER_REQUIRED",
    });

    const activeOwnersAfterLeaves = await adminPool.query<{ user_id: string }>(
      `SELECT user_id
       FROM public.memberships
       WHERE workspace_id = $1::uuid
         AND status = 'active'
         AND role = 'owner'`,
      [householdId],
    );
    expect(activeOwnersAfterLeaves.rows).toHaveLength(1);
    const survivorOwnerId = activeOwnersAfterLeaves.rows[0]!.user_id;
    const survivorOwnerCtx: Ctx = {
      workspace_id: householdId,
      user_id: survivorOwnerId,
      role: "owner",
    };
    const survivorUser = survivorOwnerId === owner1.userId ? owner1 : owner2;

    // 2. Promote member3 to owner, then fire concurrent demotions (owner -> member) of BOTH owners!
    await changeRole(survivorOwnerCtx, member3.userId, "owner", {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const owner3Ctx: Ctx = {
      workspace_id: householdId,
      user_id: member3.userId,
      role: "owner",
    };

    const [demote1, demote2] = await Promise.allSettled([
      changeRole(survivorOwnerCtx, survivorOwnerId, "member", {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
      changeRole(owner3Ctx, member3.userId, "member", {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
    ]);
    expect(
      [demote1, demote2].filter((r) => r.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      [demote1, demote2].filter((r) => r.status === "rejected"),
    ).toHaveLength(1);

    const activeOwnersAfterDemotes = await adminPool.query<{ user_id: string }>(
      `SELECT user_id
       FROM public.memberships
       WHERE workspace_id = $1::uuid
         AND status = 'active'
         AND role = 'owner'`,
      [householdId],
    );
    expect(activeOwnersAfterDemotes.rows).toHaveLength(1);

    // 3. Voluntary leave via HTTP POST /api/v1/household/leave:
    //    - Sole remaining owner -> 409 LAST_OWNER_REQUIRED
    //    - Demoted member -> 200 OK (and export before leaving works!)
    const finalOwnerId = activeOwnersAfterDemotes.rows[0]!.user_id;
    const finalOwnerUser =
      finalOwnerId === survivorUser.userId ? survivorUser : member3;
    const demotedMemberUser =
      finalOwnerId === survivorUser.userId ? member3 : survivorUser;

    const soleOwnerLeaveRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/leave",
      headers: {
        origin,
        cookie: toCookieHeader(finalOwnerUser.cookieJar),
        "x-csrf-token": finalOwnerUser.csrfToken,
        "x-workspace-id": householdId,
      },
    });
    expect(soleOwnerLeaveRes.statusCode).toBe(409);
    expect(soleOwnerLeaveRes.json().code).toBe("LAST_OWNER_REQUIRED");

    // Departing member exports data BEFORE leaving -> 200 ZIP
    const preLeaveExport = await app.inject({
      method: "GET",
      url: "/api/v1/export",
      headers: {
        cookie: toCookieHeader(demotedMemberUser.cookieJar),
        "x-workspace-id": householdId,
      },
    });
    expect(preLeaveExport.statusCode).toBe(200);
    expect(preLeaveExport.headers["content-type"]).toContain("application/zip");

    // Departing member leaves cleanly -> 200 OK
    const memberLeaveRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/leave",
      headers: {
        origin,
        cookie: toCookieHeader(demotedMemberUser.cookieJar),
        "x-csrf-token": demotedMemberUser.csrfToken,
        "x-workspace-id": householdId,
      },
    });
    expect(memberLeaveRes.statusCode).toBe(200);

    // Immediately after leaving, departing member is rejected on household (403)
    const afterLeaveRes = await app.inject({
      method: "GET",
      url: "/api/v1/accounts",
      headers: {
        cookie: toCookieHeader(demotedMemberUser.cookieJar),
        "x-workspace-id": householdId,
      },
    });
    expect(afterLeaveRes.statusCode).toBe(403);

    // 4. Verify concurrent mutual removal (Owner A removes Owner B while Owner B removes Owner A)
    //    NEVER leaves 0 active owners!
    const mutualUser = await signUpUser("Owner Mutual", { verified: true });
    const mutualTok = await invite(
      { workspace_id: householdId, user_id: finalOwnerId, role: "owner" },
      mutualUser.email,
      "owner",
      { pool: appPool, auditDb: auditPool },
    );
    await acceptInvite(mutualUser.userId, mutualTok, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const [mutualA, mutualB] = await Promise.allSettled([
      changeRole(
        { workspace_id: householdId, user_id: finalOwnerId, role: "owner" },
        mutualUser.userId,
        null,
        { bootstrapDb: bootstrapPool, authPool, auditDb: auditPool },
      ),
      changeRole(
        { workspace_id: householdId, user_id: mutualUser.userId, role: "owner" },
        finalOwnerId,
        null,
        { bootstrapDb: bootstrapPool, authPool, auditDb: auditPool },
      ),
    ]);
    expect([mutualA, mutualB].filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect([mutualA, mutualB].filter((r) => r.status === "rejected")).toHaveLength(1);

    const activeOwnersAfterMutual = await adminPool.query<{ user_id: string }>(
      `SELECT user_id
       FROM public.memberships
       WHERE workspace_id = $1::uuid
         AND status = 'active'
         AND role = 'owner'`,
      [householdId],
    );
    expect(activeOwnersAfterMutual.rows).toHaveLength(1);

    // 5. Verify workspace list & switch HTTP flow
    const survivingFinalId = activeOwnersAfterMutual.rows[0]!.user_id;
    const survivingFinalUser =
      survivingFinalId === finalOwnerUser.userId ? finalOwnerUser : mutualUser;

    const listWsRes = await app.inject({
      method: "GET",
      url: "/api/v1/workspaces",
      headers: { cookie: toCookieHeader(survivingFinalUser.cookieJar) },
    });
    expect(listWsRes.statusCode).toBe(200);
    const wsIds = (listWsRes.json().workspaces as Array<{ id: string }>).map(
      (w) => w.id,
    );
    expect(wsIds).toContain(survivingFinalUser.personalWorkspaceId);
    expect(wsIds).toContain(householdId);

    const switchRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/switch",
      headers: {
        origin,
        cookie: toCookieHeader(survivingFinalUser.cookieJar),
        "x-csrf-token": survivingFinalUser.csrfToken,
        "content-type": "application/json",
      },
      payload: { workspaceId: householdId },
    });
    expect(switchRes.statusCode).toBe(200);
    expect(switchRes.json().activeWorkspaceId).toBe(householdId);

    const listMembersRes = await app.inject({
      method: "GET",
      url: "/api/v1/household/members",
      headers: {
        cookie: toCookieHeader(survivingFinalUser.cookieJar),
        "x-workspace-id": householdId,
      },
    });
    expect(listMembersRes.statusCode).toBe(200);
    expect(listMembersRes.json().members).toHaveLength(1);

    // 6. Verify tamper-evident audit chain is intact and recorded household events (zero plaintext tokens!)
    const chain = await verifyAuditChain({ db: auditPool, keyring });
    expect(chain.ok).toBe(true);

    const actionsRes = await adminPool.query<{ action: string }>(
      "SELECT DISTINCT action FROM public.audit_events",
    );
    const recordedActions = new Set(actionsRes.rows.map((r) => r.action));
    expect(recordedActions.has(AUDIT_ACTIONS.FAMILY_INVITE_CREATE)).toBe(true);
    expect(recordedActions.has(AUDIT_ACTIONS.FAMILY_INVITE_ACCEPT)).toBe(true);
    expect(recordedActions.has(AUDIT_ACTIONS.FAMILY_MEMBER_JOIN)).toBe(true);
    expect(recordedActions.has(AUDIT_ACTIONS.PERMISSIONS_ROLE_CHANGE)).toBe(true);
    expect(recordedActions.has(AUDIT_ACTIONS.PERMISSIONS_MEMBER_REVOKE)).toBe(true);
    expect(recordedActions.has(AUDIT_ACTIONS.FAMILY_MEMBER_LEAVE)).toBe(true);
  });

  it("blocks active-member invite overwrite (409 ALREADY_MEMBER, protecting sole owner) and revokes pending invites targeting a demoted member", async () => {
    const owner = await signUpUser("Owner Guard", { verified: true });
    const member = await signUpUser("Member Guard", { verified: true });
    const bystander = await signUpUser("Bystander Guard", { verified: true });

    const created = await createHouseholdWorkspace(
      owner.userId,
      { name: "Dom Guard" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const householdId = created.workspace.id;
    const ownerCtx = created.ctx;

    // 1. Sole active owner creates a viewer invite for their OWN email and tries to accept it
    const selfDowngradeToken = await invite(ownerCtx, owner.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });

    await expect(
      acceptInvite(owner.userId, selfDowngradeToken, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "ALREADY_MEMBER" });

    // Also verify via HTTP POST /api/v1/household/invites/accept -> 409 ALREADY_MEMBER
    const httpSelfAccept = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: { token: selfDowngradeToken },
    });
    expect(httpSelfAccept.statusCode).toBe(409);
    expect(httpSelfAccept.json().code).toBe("ALREADY_MEMBER");

    // Sole owner is STILL active owner (1 active owner), and invite was NOT consumed!
    const ownerCheck = await adminPool.query<{
      role: string;
      status: string;
      epoch: string;
    }>(
      `SELECT role, status, epoch::text AS epoch
       FROM public.memberships
       WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
      [householdId, owner.userId],
    );
    expect(ownerCheck.rows[0]).toEqual({
      role: "owner",
      status: "active",
      epoch: "1",
    });

    const selfInvCheck = await adminPool.query<{
      accepted_at: Date | null;
      revoked_at: Date | null;
    }>(
      "SELECT accepted_at, revoked_at FROM public.workspace_invites WHERE token_hash = $1::text",
      [sha256Hex(selfDowngradeToken)],
    );
    expect(selfInvCheck.rows[0]).toEqual({
      accepted_at: null,
      revoked_at: null,
    });

    // 2. Invite member as 'member' and accept using a URL fragment (#invite=...)
    const memberTok = await invite(ownerCtx, member.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const fragmentUrl = `${origin}/household#invite=${encodeURIComponent(memberTok)}`;
    const acceptedMember = await acceptInvite(member.userId, fragmentUrl, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    expect(acceptedMember.workspaceId).toBe(householdId);
    expect(acceptedMember.role).toBe("member");

    // 3. Owner creates a pending 'owner' invite targeting member's email
    const escalatingOwnerInvite = await invite(ownerCtx, member.email, "owner", {
      pool: appPool,
      auditDb: auditPool,
    });

    // Active member CANNOT accept the older/pending invite to self-escalate -> 409 ALREADY_MEMBER
    await expect(
      acceptInvite(member.userId, escalatingOwnerInvite, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "ALREADY_MEMBER" });

    // 4. Demoting member (member -> viewer) MUST immediately revoke pending invites targeting their email
    await changeRole(ownerCtx, member.userId, "viewer", {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const revokedEscRow = await adminPool.query<{
      revoked_at: Date | null;
      revoke_reason: string | null;
    }>(
      "SELECT revoked_at, revoke_reason FROM public.workspace_invites WHERE token_hash = $1::text",
      [sha256Hex(escalatingOwnerInvite)],
    );
    expect(revokedEscRow.rows[0]?.revoked_at).not.toBeNull();
    expect(revokedEscRow.rows[0]?.revoke_reason).toBe("member_role_changed");

    await expect(
      acceptInvite(member.userId, escalatingOwnerInvite, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "INVITE_REVOKED" });

    // 5. Promote member -> owner, have them create an invite for bystander AND have owner create
    //    an invite targeting member's email, then demote member (owner -> viewer): BOTH must be revoked!
    await changeRole(ownerCtx, member.userId, "owner", {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const memberOwnerCtx: Ctx = {
      workspace_id: householdId,
      user_id: member.userId,
      role: "owner",
    };

    const inviteCreatedByDemoted = await invite(
      memberOwnerCtx,
      bystander.email,
      "member",
      { pool: appPool, auditDb: auditPool },
    );
    const inviteTargetingDemoted = await invite(
      ownerCtx,
      member.email,
      "owner",
      { pool: appPool, auditDb: auditPool },
    );

    await changeRole(ownerCtx, member.userId, "viewer", {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const bothRevoked = await adminPool.query<{
      token_hash: string;
      revoked_at: Date | null;
      revoke_reason: string | null;
    }>(
      `SELECT token_hash, revoked_at, revoke_reason
       FROM public.workspace_invites
       WHERE token_hash = ANY($1::text[])`,
      [[sha256Hex(inviteCreatedByDemoted), sha256Hex(inviteTargetingDemoted)]],
    );
    const byHash = new Map(bothRevoked.rows.map((r) => [r.token_hash, r]));
    expect(byHash.get(sha256Hex(inviteCreatedByDemoted))?.revoked_at).not.toBeNull();
    expect(byHash.get(sha256Hex(inviteCreatedByDemoted))?.revoke_reason).toBe(
      "inviter_demoted",
    );
    expect(byHash.get(sha256Hex(inviteTargetingDemoted))?.revoked_at).not.toBeNull();
    expect(byHash.get(sha256Hex(inviteTargetingDemoted))?.revoke_reason).toBe(
      "member_role_changed",
    );

    // Also confirm legacy ?invite= URL extraction still works when pasted manually
    const legacyTok = await invite(ownerCtx, bystander.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    const legacyAccepted = await acceptInvite(
      bystander.userId,
      `${origin}/household?invite=${encodeURIComponent(legacyTok)}`,
      { bootstrapDb: bootstrapPool, authPool, auditDb: auditPool },
    );
    expect(legacyAccepted.workspaceId).toBe(householdId);
    expect(legacyAccepted.role).toBe("viewer");
  });

  it("closes the pre-commit TOCTOU window via FOR SHARE lock_and_verify_context on public.memberships", async () => {
    const owner = await signUpUser("Owner Lock", { verified: true });
    const member = await signUpUser("Member Lock", { verified: true });

    const created = await createHouseholdWorkspace(
      owner.userId,
      { name: "Dom Lock" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const householdId = created.workspace.id;
    const ownerCtx = created.ctx;

    const tok = await invite(ownerCtx, member.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accepted = await acceptInvite(member.userId, tok, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const memberCtx: Ctx = {
      workspace_id: householdId,
      user_id: member.userId,
      role: "member",
    };

    const sharedAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "idempotency-key": "m2-01-lock-shared-acc",
        "content-type": "application/json",
      },
      payload: {
        name: "Lock Shared",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "5000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(sharedAccRes.statusCode).toBe(201);
    const sharedAcc = sharedAccRes.json().account as {
      id: string;
      scopeId: string;
      ownerUserId: string;
    };

    // Direction A: Worker acquires lock_and_verify_context (FOR SHARE on memberships) right before COMMIT;
    // concurrent changeRole MUST block until worker finishes COMMIT (cannot return 200 before worker commits!).
    const workerClient = await workerPool.connect();
    let changeRoleSettled = false;
    let changeRolePromise: Promise<unknown> | null = null;
    try {
      await workerClient.query("BEGIN");
      await workerClient.query(
        "SELECT pg_catalog.set_config('app.workspace_id', $1, true), pg_catalog.set_config('app.user_id', $2, true), pg_catalog.set_config('app.role', $3, true), pg_catalog.set_config('app.epoch', $4, true)",
        [householdId, member.userId, "member", accepted.epoch.toString()],
      );
      const lockRes = await workerClient.query<{ ok: boolean }>(
        "SELECT app_rls.lock_and_verify_context(ARRAY['owner', 'member', 'viewer']) AS ok",
      );
      expect(lockRes.rows[0]?.ok).toBe(true);

      changeRolePromise = changeRole(ownerCtx, member.userId, "viewer", {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      }).finally(() => {
        changeRoleSettled = true;
      });

      // Give changeRole time to hit the FOR UPDATE lock on memberships
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(changeRoleSettled).toBe(false);

      await workerClient.query("COMMIT");
    } finally {
      workerClient.release();
    }
    await changeRolePromise;
    expect(changeRoleSettled).toBe(true);

    // Direction B: Uncommitted change_member_role holds FOR UPDATE on memberships;
    // worker's withScope(..., { expectedEpoch }) MUST block on lock_and_verify_context until
    // change_member_role commits, then roll back with 403 MEMBERSHIP_EPOCH_CHANGED and 0 writes!
    const memberViewerCtx: Ctx = {
      workspace_id: householdId,
      user_id: member.userId,
      role: "member",
    };
    // Re-promote member to 'member' so they can write a shared transaction
    await changeRole(ownerCtx, member.userId, "member", {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const freshResolved = await resolveMembershipWithEpoch(
      member.userId,
      householdId,
      bootstrapPool,
    );
    expect(freshResolved.ctx.role).toBe("member");

    const bootClient = await bootstrapPool.connect();
    let workerSettled = false;
    let workerError: unknown = null;
    try {
      await bootClient.query("BEGIN");
      const revokeRes = await bootClient.query<{ outcome: string }>(
        "SELECT outcome FROM app_bootstrap.change_member_role($1::uuid, 'owner', $2::uuid, $3::uuid, NULL, $4::text)",
        [owner.userId, householdId, member.userId, member.email],
      );
      expect(revokeRes.rows[0]?.outcome).toBe("ok");

      // Launch worker transaction with the now-being-revoked epoch while bootClient is STILL UNCOMMITTED
      const workerPromise = withScope(
        memberViewerCtx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               base_amount_minor, base_currency, payee, title
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, '2026-04-04', -250, 'PLN',
               -250, 'PLN', 'PreCommit Race Payee', 'Must Rollback'
             )`,
            [householdId, sharedAcc.scopeId, sharedAcc.ownerUserId, sharedAcc.id],
          );
        },
        { pool: workerPool, expectedEpoch: freshResolved.epoch },
      )
        .catch((err: unknown) => {
          workerError = err;
        })
        .finally(() => {
          workerSettled = true;
        });

      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(workerSettled).toBe(false);

      await bootClient.query("COMMIT");
      await workerPromise;
    } finally {
      bootClient.release();
    }

    expect(workerSettled).toBe(true);
    expect(workerError).toBeInstanceOf(ForbiddenError);
    expect(workerError).toMatchObject({
      statusCode: 403,
      code: "MEMBERSHIP_EPOCH_CHANGED",
    });

    const racePersisted = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.transactions WHERE payee = 'PreCommit Race Payee'",
    );
    expect(Number(racePersisted.rows[0]?.cnt)).toBe(0);
  });

  it("enforces server-side household module gate on invite creation & role updates while keeping leave/remove/revoke/accept/list/workspaces available, and serializes entitlement member limits", async () => {
    const owner = await signUpUser("Owner Module", { verified: true });
    const memberA = await signUpUser("Member ModA", { verified: true });
    const memberB = await signUpUser("Member ModB", { verified: true });

    const createWsRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: { name: "Dom Module Gate", kind: "household" },
    });
    expect(createWsRes.statusCode).toBe(201);
    const householdId = createWsRes.json().workspace.id as string;

    // Issue two invites while household module is enabled (default for household workspaces)
    const invARes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "content-type": "application/json",
      },
      payload: { email: memberA.email, role: "member" },
    });
    expect(invARes.statusCode).toBe(201);
    const tokA = invARes.json().token as string;

    const invBRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "content-type": "application/json",
      },
      payload: { email: memberB.email, role: "member" },
    });
    expect(invBRes.statusCode).toBe(201);
    const tokB = invBRes.json().token as string;

    const invExtraRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "content-type": "application/json",
      },
      payload: { email: "revoke-me@tresorium.test", role: "viewer" },
    });
    expect(invExtraRes.statusCode).toBe(201);
    const extraInviteId = invExtraRes.json().invite.id as string;

    // Member A joins while module is enabled
    const accARes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin,
        cookie: toCookieHeader(memberA.cookieJar),
        "x-csrf-token": memberA.csrfToken,
        "content-type": "application/json",
      },
      payload: { token: tokA },
    });
    expect(accARes.statusCode).toBe(200);

    // Disable the household module via PUT /api/v1/modules
    const disableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "idempotency-key": "m2-01-disable-household",
        "content-type": "application/json",
      },
      payload: { enabledModules: [] },
    });
    expect(disableRes.statusCode).toBe(200);

    // 1. POST /api/v1/household/invites -> 403 MODULE_DISABLED
    const gatedInvite = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "content-type": "application/json",
      },
      payload: { email: "blocked@tresorium.test", role: "viewer" },
    });
    expect(gatedInvite.statusCode).toBe(403);
    expect(gatedInvite.json().code).toBe("MODULE_DISABLED");

    // 2. PATCH /api/v1/household/members/:userId -> 403 MODULE_DISABLED
    const gatedRoleChange = await app.inject({
      method: "PATCH",
      url: `/api/v1/household/members/${memberA.userId}`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "content-type": "application/json",
      },
      payload: { role: "viewer" },
    });
    expect(gatedRoleChange.statusCode).toBe(403);
    expect(gatedRoleChange.json().code).toBe("MODULE_DISABLED");

    // 3. Always-available endpoints STILL work when household module is disabled:
    //    GET /household/members, GET /household/invites, DELETE /household/invites/:id,
    //    POST /household/invites/accept, DELETE /household/members/:userId, POST /household/leave, /workspaces
    const listMembersDisabled = await app.inject({
      method: "GET",
      url: "/api/v1/household/members",
      headers: {
        cookie: toCookieHeader(owner.cookieJar),
        "x-workspace-id": householdId,
      },
    });
    expect(listMembersDisabled.statusCode).toBe(200);

    const revokeDisabled = await app.inject({
      method: "DELETE",
      url: `/api/v1/household/invites/${extraInviteId}`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "idempotency-key": "m2-01-revoke-disabled",
      },
    });
    expect(revokeDisabled.statusCode).toBe(200);

    const acceptDisabled = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin,
        cookie: toCookieHeader(memberB.cookieJar),
        "x-csrf-token": memberB.csrfToken,
        "content-type": "application/json",
      },
      payload: { token: tokB },
    });
    expect(acceptDisabled.statusCode).toBe(200);

    const leaveDisabled = await app.inject({
      method: "POST",
      url: "/api/v1/household/leave",
      headers: {
        origin,
        cookie: toCookieHeader(memberB.cookieJar),
        "x-csrf-token": memberB.csrfToken,
        "x-workspace-id": householdId,
      },
    });
    expect(leaveDisabled.statusCode).toBe(200);

    const removeDisabled = await app.inject({
      method: "DELETE",
      url: `/api/v1/household/members/${memberA.userId}`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
      },
    });
    expect(removeDisabled.statusCode).toBe(200);

    // 4. Re-enable household module -> POST /household/invites and PATCH /household/members/:userId succeed again
    const reenableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "idempotency-key": "m2-01-reenable-household",
        "content-type": "application/json",
      },
      payload: { enabledModules: ["household"] },
    });
    expect(reenableRes.statusCode).toBe(200);

    const reinvRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "content-type": "application/json",
      },
      payload: { email: memberA.email, role: "member" },
    });
    expect(reinvRes.statusCode).toBe(201);
    const accReinv = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin,
        cookie: toCookieHeader(memberA.cookieJar),
        "x-csrf-token": memberA.csrfToken,
        "content-type": "application/json",
      },
      payload: { token: reinvRes.json().token as string },
    });
    expect(accReinv.statusCode).toBe(200);

    const roleUpdateReenabled = await app.inject({
      method: "PATCH",
      url: `/api/v1/household/members/${memberA.userId}`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "content-type": "application/json",
      },
      payload: { role: "viewer" },
    });
    expect(roleUpdateReenabled.statusCode).toBe(200);

    // 5. Concurrent entitlement member-limit enforcement (zero TOCTOU):
    //    Spin up a server with members cap = 2n on a fresh 1-owner household, fire 3 concurrent invites ->
    //    strictly 1 succeeds (201) and 2 fail (409 ENTITLEMENT_LIMIT_REACHED)!
    const cappedApp = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      entitlementProvider: {
        get: async () => ({
          revision: 1n,
          expiresAt: null,
          limits: {
            members: 2n,
            connections: null,
            storageBytes: null,
          },
        }),
      },
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });
    try {
      const capWs = await createHouseholdWorkspace(
        owner.userId,
        { name: "Dom Capped" },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const capWsId = capWs.workspace.id;

      const concurrentResponses = await Promise.all([
        cappedApp.inject({
          method: "POST",
          url: "/api/v1/household/invites",
          headers: {
            origin,
            cookie: toCookieHeader(owner.cookieJar),
            "x-csrf-token": owner.csrfToken,
            "x-workspace-id": capWsId,
            "content-type": "application/json",
          },
          payload: { email: "cap-1@tresorium.test", role: "member" },
        }),
        cappedApp.inject({
          method: "POST",
          url: "/api/v1/household/invites",
          headers: {
            origin,
            cookie: toCookieHeader(owner.cookieJar),
            "x-csrf-token": owner.csrfToken,
            "x-workspace-id": capWsId,
            "content-type": "application/json",
          },
          payload: { email: "cap-2@tresorium.test", role: "member" },
        }),
        cappedApp.inject({
          method: "POST",
          url: "/api/v1/household/invites",
          headers: {
            origin,
            cookie: toCookieHeader(owner.cookieJar),
            "x-csrf-token": owner.csrfToken,
            "x-workspace-id": capWsId,
            "content-type": "application/json",
          },
          payload: { email: "cap-3@tresorium.test", role: "member" },
        }),
      ]);

      const createdCount = concurrentResponses.filter(
        (r) => r.statusCode === 201,
      ).length;
      const limitRejected = concurrentResponses.filter(
        (r) =>
          r.statusCode === 409 &&
          r.json().code === "ENTITLEMENT_LIMIT_REACHED",
      );
      expect(createdCount).toBe(1);
      expect(limitRejected).toHaveLength(2);

      const dbPending = await adminPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM public.workspace_invites
         WHERE workspace_id = $1::uuid
           AND accepted_at IS NULL
           AND revoked_at IS NULL`,
        [capWsId],
      );
      expect(Number(dbPending.rows[0]?.cnt)).toBe(1);
    } finally {
      await cappedApp.close();
    }
  });
});
