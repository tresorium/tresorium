import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import {
  resetSubscriptionSplitWorkerCursor,
  runDueSubscriptionSplitAccruals,
} from "../../apps/api/src/subscriptionSplits.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  computeSubscriptionSplitShares,
  type Id,
} from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

const ORIGIN = "http://localhost:3588";
const PASSWORD = "Splits-Reminders-Password-2026!";

interface UserSession {
  readonly userId: Id;
  readonly email: string;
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

function mergeCookies(existing: string, incoming: string): string {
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

async function signUp(
  app: Awaited<ReturnType<typeof buildServer>>,
  name: string,
  email: string,
): Promise<UserSession> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    payload: { name, email, password: PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  let cookieHeader = extractCookieHeader(res.headers["set-cookie"]);
  const csrfRes = await app.inject({
    method: "GET",
    url: "/api/security/csrf",
    headers: { cookie: cookieHeader },
  });
  expect(csrfRes.statusCode).toBe(200);
  cookieHeader = mergeCookies(
    cookieHeader,
    extractCookieHeader(csrfRes.headers["set-cookie"]),
  );
  const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;
  const meRes = await app.inject({
    method: "GET",
    url: "/api/me",
    headers: { cookie: cookieHeader },
  });
  expect(meRes.statusCode).toBe(200);
  const userId = (meRes.json() as { userId: Id }).userId;
  return { userId, email, cookieHeader, csrfToken };
}

function authHeaders(
  user: UserSession,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    origin: ORIGIN,
    cookie: user.cookieHeader,
    "x-csrf-token": user.csrfToken,
    ...extra,
  };
}

function writeHeaders(
  user: UserSession,
  extra: Record<string, string> = {},
): Record<string, string> {
  return authHeaders(user, {
    "content-type": "application/json",
    "idempotency-key": crypto.randomUUID(),
    ...extra,
  });
}

function bodylessWriteHeaders(
  user: UserSession,
  extra: Record<string, string> = {},
): Record<string, string> {
  return authHeaders(user, {
    "idempotency-key": crypto.randomUUID(),
    ...extra,
  });
}

async function setModules(
  app: Awaited<ReturnType<typeof buildServer>>,
  user: UserSession,
  enabledModules: string[],
  workspaceId?: Id,
): Promise<void> {
  const res = await app.inject({
    method: "PUT",
    url: "/api/v1/modules",
    headers: writeHeaders(
      user,
      workspaceId ? { "x-workspace-id": workspaceId } : {},
    ),
    payload: { enabledModules },
  });
  expect(res.statusCode).toBe(200);
}

async function createAccountAndMethod(
  app: Awaited<ReturnType<typeof buildServer>>,
  user: UserSession,
  visibility: "private" | "shared",
  label: string,
  workspaceId?: Id,
): Promise<{ accountId: Id; paymentMethodId: Id }> {
  const wsHeader: Record<string, string> = workspaceId
    ? { "x-workspace-id": workspaceId }
    : {};

  const accRes = await app.inject({
    method: "POST",
    url: "/api/v1/accounts",
    headers: writeHeaders(user, wsHeader),
    payload: {
      name: `${label} Checking`,
      kind: "checking",
      currency: "PLN",
      visibility,
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    },
  });
  expect(accRes.statusCode).toBe(201);
  const accountId = (accRes.json() as { account: { id: Id } }).account.id;

  const pmRes = await app.inject({
    method: "POST",
    url: "/api/v1/payment-methods",
    headers: writeHeaders(user, wsHeader),
    payload: {
      label: `${label} Card`,
      kind: "virtual",
      accountId,
      last4: "4242",
    },
  });
  expect(pmRes.statusCode).toBe(201);
  const paymentMethodId = (pmRes.json() as { paymentMethod: { id: Id } })
    .paymentMethod.id;

  return { accountId, paymentMethodId };
}

async function createSubscriptionHelper(
  app: Awaited<ReturnType<typeof buildServer>>,
  user: UserSession,
  params: {
    paymentMethodId: Id;
    payee: string;
    label: string;
    amountMinor: string;
    nextDueOn: string;
    anchorDay?: number;
    status?: "active" | "paused";
    workspaceId?: Id;
  },
): Promise<{ id: Id; revision: string }> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/subscriptions",
    headers: writeHeaders(
      user,
      params.workspaceId ? { "x-workspace-id": params.workspaceId } : {},
    ),
    payload: {
      paymentMethodId: params.paymentMethodId,
      payee: params.payee,
      label: params.label,
      amountMinor: params.amountMinor,
      currency: "PLN",
      cadence: "monthly",
      nextDueOn: params.nextDueOn,
      ...(params.anchorDay !== undefined
        ? { anchorDay: params.anchorDay }
        : {}),
      ...(params.status ? { status: params.status } : {}),
    },
  });
  expect(res.statusCode).toBe(201);
  const sub = (res.json() as { subscription: { id: Id; revision: string } })
    .subscription;
  return sub;
}

async function createLocalPartyHelper(
  app: Awaited<ReturnType<typeof buildServer>>,
  user: UserSession,
  alias: string,
  visibility: "private" | "shared",
  workspaceId?: Id,
): Promise<Id> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/local-parties",
    headers: writeHeaders(
      user,
      workspaceId ? { "x-workspace-id": workspaceId } : {},
    ),
    payload: { alias, visibility },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { party: { id: Id } }).party.id;
}

describe("Task 3: Subscription Splits API, Idempotent Accrual Worker, Loan Reminders & Per-User BLIK Phone", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let workerPool: ReturnType<TestDatabase["createPool"]>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;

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

    workerPool = db.createPool(workerUrl);
    adminPool = db.createPool(db.connectionString);

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      pool: db.createPool(appUrl),
      workerPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      authOptions: {
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
        rpID: "localhost",
        keyring,
        authPool: db.createPool(authUrl),
        bootstrapDb: db.createPool(bootstrapUrl),
        auditDb: db.createPool(auditUrl),
        secureCookies: false,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  });

  it("supports equal, exact, and shares split CRUD and preserves accrued personal_loans on DELETE", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const owner = await signUp(
      app,
      "Split Owner",
      `split-crud-${suffix}@tresorium.test`,
    );
    await setModules(app, owner, ["subscriptions_cards", "personal_loans"]);

    const { paymentMethodId } = await createAccountAndMethod(
      app,
      owner,
      "private",
      "Main",
    );
    const sub = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "Spotify",
      label: "Spotify Family",
      amountMinor: "1000",
      nextDueOn: "2026-05-01",
    });

    const kubaId = await createLocalPartyHelper(app, owner, "Kuba", "private");
    const olaId = await createLocalPartyHelper(app, owner, "Ola", "private");

    // Initially no split
    const initialGet = await app.inject({
      method: "GET",
      url: `/api/v1/subscriptions/${sub.id}/split`,
      headers: authHeaders(owner),
    });
    expect(initialGet.statusCode).toBe(200);
    expect(initialGet.json()).toEqual({ split: null });

    // 1. PUT equal split (1000 / 3 -> owner 334, friends 333 + 333)
    const putEqual = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: kubaId }, { partyId: olaId }],
      },
    });
    expect(putEqual.statusCode).toBe(200);
    const equalSplit = (putEqual.json() as { split: any }).split;
    expect(equalSplit.splitMode).toBe("equal");
    expect(equalSplit.totalMinor).toBe("1000");
    expect(equalSplit.ownMinor).toBe("334");
    expect(equalSplit.receivableMinor).toBe("666");
    expect(equalSplit.participants).toHaveLength(2);
    expect(equalSplit.participants[0].computedShareMinor).toBe("333");
    expect(equalSplit.participants[1].computedShareMinor).toBe("333");

    // GET /api/v1/subscriptions/splits lists the configured split
    const listSplits = await app.inject({
      method: "GET",
      url: "/api/v1/subscriptions/splits",
      headers: authHeaders(owner),
    });
    expect(listSplits.statusCode).toBe(200);
    const listed = listSplits.json() as { splits: Array<{ subscriptionId: Id }> };
    expect(listed.splits.some((s) => s.subscriptionId === sub.id)).toBe(true);

    // 2. PUT exact split (1000 total -> Kuba 400, Ola 250 -> ownMinor 350)
    const putExact = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "exact",
        ownerIncluded: true,
        dueOffsetDays: 5,
        autoAccrue: true,
        enabled: true,
        participants: [
          { partyId: kubaId, exactMinor: "400" },
          { partyId: olaId, exactMinor: "250" },
        ],
      },
    });
    expect(putExact.statusCode).toBe(200);
    const exactSplit = (putExact.json() as { split: any }).split;
    expect(exactSplit.splitMode).toBe("exact");
    expect(exactSplit.ownMinor).toBe("350");
    expect(exactSplit.receivableMinor).toBe("650");
    expect(exactSplit.participants[0].computedShareMinor).toBe("400");
    expect(exactSplit.participants[1].computedShareMinor).toBe("250");

    // 3. PUT shares split (owner weight 2, Kuba 1, Ola 1 -> 500, 250, 250)
    const putShares = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "shares",
        ownerIncluded: true,
        ownerShareWeight: 2,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [
          { partyId: kubaId, shareWeight: 1 },
          { partyId: olaId, shareWeight: 1 },
        ],
      },
    });
    expect(putShares.statusCode).toBe(200);
    const sharesSplit = (putShares.json() as { split: any }).split;
    expect(sharesSplit.splitMode).toBe("shares");
    expect(sharesSplit.ownerShareWeight).toBe(2);
    expect(sharesSplit.ownMinor).toBe("500");
    expect(sharesSplit.receivableMinor).toBe("500");

    // Accrue one period before deleting
    const accrueRes = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${sub.id}/split/accrue`,
      headers: writeHeaders(owner),
      payload: { periodKey: "2026-05-01" },
    });
    expect(accrueRes.statusCode).toBe(200);
    const accruedBody = accrueRes.json() as any;
    expect(accruedBody.created).toBe(true);
    expect(accruedBody.accrued).toBe(true);
    expect(accruedBody.alreadyAccrued).toBe(false);
    expect(accruedBody.claims).toHaveLength(2);
    expect(accruedBody.accrual.dueOn).toBe("2026-05-08");
    expect(accruedBody.claims[0].principalMinor).toBe("250");
    expect(accruedBody.claims[0].ownMinor).toBe("500");
    expect(accruedBody.claims[1].principalMinor).toBe("250");
    expect(accruedBody.claims[1].ownMinor).toBe("0");
    expect(accruedBody.claims[0].occurredOn).toBe("2026-05-01");
    expect(accruedBody.claims[0].dueOn).toBe("2026-05-08");

    // Repeat manual accrual on same period returns alreadyAccrued: true with 0 new rows
    const repeatAccrue = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${sub.id}/split/accrue`,
      headers: writeHeaders(owner),
      payload: { periodKey: "2026-05-01" },
    });
    expect(repeatAccrue.statusCode).toBe(200);
    const repeatBody = repeatAccrue.json() as any;
    expect(repeatBody.created).toBe(false);
    expect(repeatBody.accrued).toBe(false);
    expect(repeatBody.alreadyAccrued).toBe(true);
    expect(repeatBody.accrual.id).toBe(accruedBody.accrual.id);
    expect(repeatBody.claims).toHaveLength(2);

    // DELETE /api/v1/personal-loans/:id on an accrued loan returns 409 (not 500)
    const delLoanRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/personal-loans/${accruedBody.claims[0].id}`,
      headers: bodylessWriteHeaders(owner),
    });
    expect(delLoanRes.statusCode).toBe(409);
    expect((delLoanRes.json() as { code: string }).code).toBe(
      "LINKED_SUBSCRIPTION_SPLIT",
    );

    // DELETE split rule preserves already accrued personal_loans
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/subscriptions/${sub.id}/split`,
      headers: bodylessWriteHeaders(owner),
    });
    expect(delRes.statusCode).toBe(204);

    const revAfterFirstDel = await adminPool.query<{ revision: string }>(
      `SELECT revision::text AS revision
       FROM public.subscription_splits
       WHERE subscription_id = $1::uuid`,
      [sub.id],
    );

    // Repeat DELETE on an already soft-deleted split is a clean no-op (no revision bump)
    const repeatDelRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/subscriptions/${sub.id}/split`,
      headers: bodylessWriteHeaders(owner),
    });
    expect(repeatDelRes.statusCode).toBe(204);
    const revAfterSecondDel = await adminPool.query<{ revision: string }>(
      `SELECT revision::text AS revision
       FROM public.subscription_splits
       WHERE subscription_id = $1::uuid`,
      [sub.id],
    );
    expect(revAfterSecondDel.rows[0]?.revision).toBe(
      revAfterFirstDel.rows[0]?.revision,
    );

    // GET now returns { split: null }
    const afterDelGet = await app.inject({
      method: "GET",
      url: `/api/v1/subscriptions/${sub.id}/split`,
      headers: authHeaders(owner),
    });
    expect(afterDelGet.statusCode).toBe(200);
    expect(afterDelGet.json()).toEqual({ split: null });

    // Accrued personal_loans are still intact!
    const loansRes = await app.inject({
      method: "GET",
      url: "/api/v1/personal-loans?asOf=2026-05-10",
      headers: authHeaders(owner),
    });
    expect(loansRes.statusCode).toBe(200);
    const loansBody = loansRes.json() as { claims: Array<{ id: Id }> };
    expect(loansBody.claims).toHaveLength(2);

    // Re-creating split via PUT cleanly re-enables the subscription's split
    const rePut = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: kubaId }],
      },
    });
    expect(rePut.statusCode).toBe(200);
    const reSplit = (rePut.json() as { split: any }).split;
    expect(reSplit.enabled).toBe(true);
    expect(reSplit.ownMinor).toBe("500");
    expect(reSplit.recentAccruals).toHaveLength(1);
  });

  it("enforces dual module gating (subscriptions_cards + personal_loans), viewer 403, and same-scope party validation", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const owner = await signUp(
      app,
      "Gate Owner",
      `gate-owner-${suffix}@tresorium.test`,
    );
    const viewer = await signUp(
      app,
      "Gate Viewer",
      `gate-viewer-${suffix}@tresorium.test`,
    );

    // Create household workspace with both private and shared scopes
    const createHh = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: writeHeaders(owner),
      payload: {
        name: "Split Gate HH",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
    });
    expect(createHh.statusCode).toBe(201);
    const hhWsId = (createHh.json() as { workspace: { id: Id } }).workspace.id;

    await adminPool.query(
      `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
      [viewer.userId],
    );

    const invRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: writeHeaders(owner, { "x-workspace-id": hhWsId }),
      payload: { email: viewer.email, role: "viewer" },
    });
    expect(invRes.statusCode).toBe(201);
    const acceptRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: writeHeaders(viewer),
      payload: { token: (invRes.json() as { token: string }).token },
    });
    expect(acceptRes.statusCode).toBe(200);

    await setModules(
      app,
      owner,
      ["household", "subscriptions_cards", "personal_loans"],
      hhWsId,
    );

    const sharedPm = await createAccountAndMethod(
      app,
      owner,
      "shared",
      "Shared",
      hhWsId,
    );
    const sharedSub = await createSubscriptionHelper(app, owner, {
      paymentMethodId: sharedPm.paymentMethodId,
      payee: "Netflix",
      label: "Netflix 4K",
      amountMinor: "6000",
      nextDueOn: "2026-05-01",
      workspaceId: hhWsId,
    });

    const privatePartyId = await createLocalPartyHelper(
      app,
      owner,
      "PrivateFriend",
      "private",
      hhWsId,
    );
    const sharedPartyId = await createLocalPartyHelper(
      app,
      owner,
      "SharedFriend",
      "shared",
      hhWsId,
    );

    // Cross-scope partyId (private party on shared subscription) MUST fail closed
    const crossScopePut = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sharedSub.id}/split`,
      headers: writeHeaders(owner, { "x-workspace-id": hhWsId }),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: privatePartyId }],
      },
    });
    expect(crossScopePut.statusCode).toBe(422);
    expect((crossScopePut.json() as { code: string }).code).toBe(
      "SCOPE_MISMATCH",
    );

    // Valid same-scope PUT succeeds
    const validPut = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sharedSub.id}/split`,
      headers: writeHeaders(owner, { "x-workspace-id": hhWsId }),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: sharedPartyId }],
      },
    });
    expect(validPut.statusCode).toBe(200);

    // Viewer gets 403 on PUT, POST accrue, and DELETE
    const viewerPut = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sharedSub.id}/split`,
      headers: writeHeaders(viewer, { "x-workspace-id": hhWsId }),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: sharedPartyId }],
      },
    });
    expect(viewerPut.statusCode).toBe(403);

    const viewerAccrue = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${sharedSub.id}/split/accrue`,
      headers: writeHeaders(viewer, { "x-workspace-id": hhWsId }),
      payload: { periodKey: "2026-05-01" },
    });
    expect(viewerAccrue.statusCode).toBe(403);

    const viewerDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/subscriptions/${sharedSub.id}/split`,
      headers: bodylessWriteHeaders(viewer, { "x-workspace-id": hhWsId }),
    });
    expect(viewerDelete.statusCode).toBe(403);

    // Disable personal_loans -> 403 MODULE_DISABLED on split & reminders routes
    await setModules(app, owner, ["household", "subscriptions_cards"], hhWsId);
    const noLoansGet = await app.inject({
      method: "GET",
      url: `/api/v1/subscriptions/${sharedSub.id}/split`,
      headers: authHeaders(owner, { "x-workspace-id": hhWsId }),
    });
    expect(noLoansGet.statusCode).toBe(403);
    expect((noLoansGet.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    const noLoansReminders = await app.inject({
      method: "GET",
      url: "/api/v1/personal-loans/reminders",
      headers: authHeaders(owner, { "x-workspace-id": hhWsId }),
    });
    expect(noLoansReminders.statusCode).toBe(403);
    expect((noLoansReminders.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    // Disable subscriptions_cards (with personal_loans enabled) -> 403 MODULE_DISABLED on split routes
    await setModules(app, owner, ["household", "personal_loans"], hhWsId);
    const noSubsAccrue = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${sharedSub.id}/split/accrue`,
      headers: writeHeaders(owner, { "x-workspace-id": hhWsId }),
      payload: { periodKey: "2026-05-01" },
    });
    expect(noSubsAccrue.statusCode).toBe(403);
    expect((noSubsAccrue.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );
  });

  it("handles concurrent manual accrue race cleanly with exactly 1 accrual row and 1 set of loans", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const owner = await signUp(
      app,
      "Race Owner",
      `race-owner-${suffix}@tresorium.test`,
    );
    await setModules(app, owner, ["subscriptions_cards", "personal_loans"]);

    const { paymentMethodId } = await createAccountAndMethod(
      app,
      owner,
      "private",
      "Race",
    );
    const sub = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "YouTube Premium",
      label: "YT Family",
      amountMinor: "3600",
      nextDueOn: "2026-05-01",
    });

    const p1 = await createLocalPartyHelper(app, owner, "Marek", "private");
    const p2 = await createLocalPartyHelper(app, owner, "Zosia", "private");

    const putRes = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: p1 }, { partyId: p2 }],
      },
    });
    expect(putRes.statusCode).toBe(200);

    // Fire 2 simultaneous manual accrue requests with distinct Idempotency-Key headers
    const [r1, r2] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/subscriptions/${sub.id}/split/accrue`,
        headers: writeHeaders(owner),
        payload: { periodKey: "2026-05-01" },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/subscriptions/${sub.id}/split/accrue`,
        headers: writeHeaders(owner),
        payload: { periodKey: "2026-05-01" },
      }),
    ]);

    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    const b1 = r1.json() as {
      created: boolean;
      accrued: boolean;
      alreadyAccrued: boolean;
      accrual: { id: Id };
    };
    const b2 = r2.json() as {
      created: boolean;
      accrued: boolean;
      alreadyAccrued: boolean;
      accrual: { id: Id };
    };

    expect(b1.accrual.id).toBe(b2.accrual.id);
    expect([b1.accrued, b2.accrued].sort()).toEqual([false, true]);
    expect([b1.alreadyAccrued, b2.alreadyAccrued].sort()).toEqual([
      false,
      true,
    ]);

    const accrualCount = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.subscription_split_accruals
       WHERE subscription_id = $1::uuid`,
      [sub.id],
    );
    expect(accrualCount.rows[0]?.cnt).toBe("1");

    const loanCount = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.subscription_split_accrual_items AS ai
       JOIN public.subscription_split_accruals AS a ON a.id = ai.accrual_id
       WHERE a.subscription_id = $1::uuid`,
      [sub.id],
    );
    expect(loanCount.rows[0]?.cnt).toBe("2");
  });

  it("accrues due active subscriptions once via worker and skips paused, cancelled, or module-disabled splits", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const owner = await signUp(
      app,
      "Worker Owner",
      `worker-owner-${suffix}@tresorium.test`,
    );
    await setModules(app, owner, ["subscriptions_cards", "personal_loans"]);

    const { paymentMethodId } = await createAccountAndMethod(
      app,
      owner,
      "private",
      "Worker",
    );
    const friendId = await createLocalPartyHelper(
      app,
      owner,
      "Bartek",
      "private",
    );

    // 1. Active & due subscription (next_due_on in the past)
    const activeDue = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "iCloud+",
      label: "iCloud 2TB",
      amountMinor: "4999",
      nextDueOn: "2025-01-15",
    });
    // 2. Paused due subscription -> must be skipped
    const pausedDue = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "HBO Max",
      label: "Max Paused",
      amountMinor: "2999",
      nextDueOn: "2025-01-15",
      status: "paused",
    });
    // 3. Cancelled due subscription -> must be skipped
    const cancelledDue = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "Disney+",
      label: "Disney Cancelled",
      amountMinor: "3799",
      nextDueOn: "2025-01-15",
    });

    for (const sub of [activeDue, pausedDue, cancelledDue]) {
      const putRes = await app.inject({
        method: "PUT",
        url: `/api/v1/subscriptions/${sub.id}/split`,
        headers: writeHeaders(owner),
        payload: {
          splitMode: "equal",
          ownerIncluded: true,
          dueOffsetDays: 7,
          autoAccrue: true,
          enabled: true,
          participants: [{ partyId: friendId }],
        },
      });
      expect(putRes.statusCode).toBe(200);
    }

    const cancelRes = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${cancelledDue.id}/cancel`,
      headers: bodylessWriteHeaders(owner),
    });
    expect(cancelRes.statusCode).toBe(200);

    // Run worker pass 1 pinned to 2025-01-15: accrues ONLY activeDue for that due period
    const pass1 = await runDueSubscriptionSplitAccruals(workerPool, {
      now: () => "2025-01-15T12:00:00.000Z",
    });
    expect(pass1.accrued).toBeGreaterThanOrEqual(1);

    const activeAccruals = await adminPool.query<{
      cnt: string;
      trigger_source: string;
    }>(
      `SELECT COUNT(*)::text AS cnt, MIN(trigger_source) AS trigger_source
       FROM public.subscription_split_accruals
       WHERE subscription_id = $1::uuid`,
      [activeDue.id],
    );
    expect(activeAccruals.rows[0]?.cnt).toBe("1");
    expect(activeAccruals.rows[0]?.trigger_source).toBe("scheduled");

    const skippedAccruals = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.subscription_split_accruals
       WHERE subscription_id = ANY($1::uuid[])`,
      [[pausedDue.id, cancelledDue.id]],
    );
    expect(skippedAccruals.rows[0]?.cnt).toBe("0");

    // Run worker pass 2 on the same day: already accrued, so 0 new accruals
    const pass2 = await runDueSubscriptionSplitAccruals(workerPool, {
      now: () => "2025-01-15T12:00:00.000Z",
    });
    expect(pass2.accrued).toBe(0);

    // 4. Separate workspace where personal_loans is disabled AFTER configuring split
    const owner2 = await signUp(
      app,
      "Disabled Mod Owner",
      `worker-disabled-${suffix}@tresorium.test`,
    );
    await setModules(app, owner2, ["subscriptions_cards", "personal_loans"]);
    const pm2 = await createAccountAndMethod(app, owner2, "private", "Mod2");
    const friend2 = await createLocalPartyHelper(
      app,
      owner2,
      "Ania",
      "private",
    );
    const sub2 = await createSubscriptionHelper(app, owner2, {
      paymentMethodId: pm2.paymentMethodId,
      payee: "Canva",
      label: "Canva Pro",
      amountMinor: "5000",
      nextDueOn: "2025-02-01",
    });
    const put2 = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub2.id}/split`,
      headers: writeHeaders(owner2),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: friend2 }],
      },
    });
    expect(put2.statusCode).toBe(200);

    // Now disable personal_loans — filtered out inside SQL discovery AND re-verified in withScope
    await setModules(app, owner2, ["subscriptions_cards"]);

    const pass3 = await runDueSubscriptionSplitAccruals(workerPool, {
      now: () => "2025-02-01T12:00:00.000Z",
    });
    expect(pass3.accrued).toBe(0);

    const sub2Accruals = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.subscription_split_accruals
       WHERE subscription_id = $1::uuid`,
      [sub2.id],
    );
    expect(sub2Accruals.rows[0]?.cnt).toBe("0");
  });

  it("advances next_accrual_on across month-end anchors, catches up missed periods, and stays idempotent under manual+scheduled races (C1)", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const owner = await signUp(
      app,
      "Anchored Renewal Owner",
      `c1-anchor-${suffix}@tresorium.test`,
    );
    await setModules(app, owner, ["subscriptions_cards", "personal_loans"]);
    const { paymentMethodId } = await createAccountAndMethod(
      app,
      owner,
      "private",
      "C1Card",
    );
    const friendId = await createLocalPartyHelper(
      app,
      owner,
      "Marek",
      "private",
    );

    // 1. Three consecutive month-end renewals: 2026-01-31 -> 2026-02-28 -> 2026-03-31
    const subSeq = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "Netflix MonthEnd",
      label: "Netflix 31st",
      amountMinor: "6000",
      nextDueOn: "2026-01-31",
      anchorDay: 31,
    });
    const putSeq = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${subSeq.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: friendId }],
      },
    });
    expect(putSeq.statusCode).toBe(200);

    // Period 1: 2026-01-31 -> advances next_accrual_on to 2026-02-28
    await runDueSubscriptionSplitAccruals(workerPool, {
      now: () => "2026-01-31T12:00:00.000Z",
    });
    const cur1 = await adminPool.query<{ next_accrual_on: string }>(
      `SELECT next_accrual_on::text FROM public.subscription_splits WHERE subscription_id = $1::uuid`,
      [subSeq.id],
    );
    expect(cur1.rows[0]?.next_accrual_on).toBe("2026-02-28");

    // Period 2: 2026-02-28 -> advances next_accrual_on to 2026-03-31
    await runDueSubscriptionSplitAccruals(workerPool, {
      now: () => "2026-02-28T12:00:00.000Z",
    });
    const cur2 = await adminPool.query<{ next_accrual_on: string }>(
      `SELECT next_accrual_on::text FROM public.subscription_splits WHERE subscription_id = $1::uuid`,
      [subSeq.id],
    );
    expect(cur2.rows[0]?.next_accrual_on).toBe("2026-03-31");

    // Period 3: 2026-03-31 -> advances next_accrual_on to 2026-04-30
    await runDueSubscriptionSplitAccruals(workerPool, {
      now: () => "2026-03-31T12:00:00.000Z",
    });
    const cur3 = await adminPool.query<{ next_accrual_on: string }>(
      `SELECT next_accrual_on::text FROM public.subscription_splits WHERE subscription_id = $1::uuid`,
      [subSeq.id],
    );
    expect(cur3.rows[0]?.next_accrual_on).toBe("2026-04-30");

    const seqPeriods = await adminPool.query<{ period_key: string }>(
      `SELECT period_key FROM public.subscription_split_accruals
       WHERE subscription_id = $1::uuid
       ORDER BY period_key ASC`,
      [subSeq.id],
    );
    expect(seqPeriods.rows.map((r) => r.period_key)).toEqual([
      "2026-01-31",
      "2026-02-28",
      "2026-03-31",
    ]);

    // 2. Missed-period catch-up: worker runs on 2026-03-05 -> catches Jan 31 + Feb 28 and sets next_accrual_on = 2026-03-31
    const subCatchup = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "Spotify Catchup",
      label: "Spotify 31st",
      amountMinor: "4000",
      nextDueOn: "2026-01-31",
      anchorDay: 31,
    });
    const putCatchup = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${subCatchup.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 5,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: friendId }],
      },
    });
    expect(putCatchup.statusCode).toBe(200);

    const catchupPass = await runDueSubscriptionSplitAccruals(workerPool, {
      now: () => "2026-03-05T12:00:00.000Z",
    });
    expect(catchupPass.accrued).toBeGreaterThanOrEqual(2);

    const catchupPeriods = await adminPool.query<{ period_key: string }>(
      `SELECT period_key FROM public.subscription_split_accruals
       WHERE subscription_id = $1::uuid
       ORDER BY period_key ASC`,
      [subCatchup.id],
    );
    expect(catchupPeriods.rows.map((r) => r.period_key)).toEqual([
      "2026-01-31",
      "2026-02-28",
    ]);
    const catchupCursor = await adminPool.query<{ next_accrual_on: string }>(
      `SELECT next_accrual_on::text FROM public.subscription_splits WHERE subscription_id = $1::uuid`,
      [subCatchup.id],
    );
    expect(catchupCursor.rows[0]?.next_accrual_on).toBe("2026-03-31");

    // 3. Concurrent manual + scheduled accrual race for 2026-03-31 produces strictly 1 accrual & 1 loan claim
    const [manualRes, schedRes] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/subscriptions/${subCatchup.id}/split/accrue`,
        headers: writeHeaders(owner),
        payload: { periodKey: "2026-03-31" },
      }),
      runDueSubscriptionSplitAccruals(workerPool, {
        now: () => "2026-03-31T12:00:00.000Z",
      }),
    ]);
    expect([200, 409]).toContain(manualRes.statusCode);
    expect(schedRes.scanned).toBeGreaterThanOrEqual(0);

    const mar31Rows = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.subscription_split_accruals
       WHERE subscription_id = $1::uuid AND period_key = '2026-03-31'`,
      [subCatchup.id],
    );
    expect(mar31Rows.rows[0]?.cnt).toBe("1");
  });

  it("paginates past >100 paused/skipped splits via keyset cursor so later eligible workspaces never starve (I2)", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const pausedOwner = await signUp(
      app,
      "Paused Bulk Owner",
      `i2-paused-${suffix}@tresorium.test`,
    );
    const eligibleOwner = await signUp(
      app,
      "Eligible Tail Owner",
      `i2-eligible-${suffix}@tresorium.test`,
    );
    await setModules(app, pausedOwner, ["subscriptions_cards", "personal_loans"]);
    await setModules(app, eligibleOwner, ["subscriptions_cards", "personal_loans"]);

    const pausedWsId = (
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/workspaces",
          headers: authHeaders(pausedOwner),
        })
      ).json() as { activeWorkspaceId: Id }
    ).activeWorkspaceId;

    const pmPaused = await createAccountAndMethod(
      app,
      pausedOwner,
      "private",
      "PausedBulk",
    );
    const partyPaused = await createLocalPartyHelper(
      app,
      pausedOwner,
      "PausedFriend",
      "private",
    );

    // Seed 105 earlier due splits (2024-01-01) in pausedOwner's workspace directly via adminPool
    const pausedScopeRes = await adminPool.query<{ scope_id: Id }>(
      `SELECT scope_id FROM public.payment_methods WHERE id = $1::uuid`,
      [pmPaused.paymentMethodId],
    );
    const pausedScopeId = pausedScopeRes.rows[0]!.scope_id;
    for (let i = 0; i < 105; i += 1) {
      const subId = crypto.randomUUID();
      const splitId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO public.subscriptions (
           id, workspace_id, scope_id, owner_user_id, visibility,
           payment_method_id, payee, label, amount_minor, currency,
           cadence, anchor_day, next_due_on, status
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, $6::text, $6::text, 2000, 'PLN', 'monthly', 1, '2024-01-01', 'active')`,
        [
          subId,
          pausedWsId,
          pausedScopeId,
          pausedOwner.userId,
          pmPaused.paymentMethodId,
          `PausedBulkSub-${i}`,
        ],
      );
      await adminPool.query(
        `INSERT INTO public.subscription_splits (
           id, workspace_id, scope_id, owner_user_id, visibility,
           subscription_id, split_mode, owner_included, due_offset_days,
           auto_accrue, enabled, next_accrual_on
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'equal', true, 7, true, true, '2024-01-01')`,
        [splitId, pausedWsId, pausedScopeId, pausedOwner.userId, subId],
      );
      await adminPool.query(
        `INSERT INTO public.subscription_split_participants (
           workspace_id, scope_id, owner_user_id, visibility,
           split_id, party_id, sort_order
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 0)`,
        [pausedWsId, pausedScopeId, pausedOwner.userId, splitId, partyPaused],
      );
    }

    // Seed 1 eligible split with a LATER due date (2026-06-01) so it sorts strictly AFTER all 105 paused rows!
    const pmEligible = await createAccountAndMethod(
      app,
      eligibleOwner,
      "private",
      "EligibleTail",
    );
    const partyEligible = await createLocalPartyHelper(
      app,
      eligibleOwner,
      "TailFriend",
      "private",
    );
    const eligibleSub = await createSubscriptionHelper(app, eligibleOwner, {
      paymentMethodId: pmEligible.paymentMethodId,
      payee: "TailEligible",
      label: "Tail Eligible Sub",
      amountMinor: "5000",
      nextDueOn: "2026-06-01",
    });
    const putEligible = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${eligibleSub.id}/split`,
      headers: writeHeaders(eligibleOwner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: partyEligible }],
      },
    });
    expect(putEligible.statusCode).toBe(200);

    // Entitlement provider suspends ONLY pausedWsId
    const entitlementProvider = {
      async get(workspaceId: Id) {
        if (workspaceId === pausedWsId) {
          return {
            revision: 1n,
            status: "suspended" as const,
            expiresAt: null,
            graceUntil: null,
            limits: { members: null, connections: null, storageBytes: null },
          };
        }
        return {
          revision: 1n,
          status: "active" as const,
          expiresAt: null,
          graceUntil: null,
          limits: { members: null, connections: null, storageBytes: null },
        };
      },
    };

    const result = await runDueSubscriptionSplitAccruals(workerPool, {
      limit: 25,
      maxPages: 20,
      entitlementProvider,
      now: () => "2026-06-01T12:00:00.000Z",
    });
    expect(result.scanned).toBeGreaterThanOrEqual(106);
    expect(result.skipped).toBeGreaterThanOrEqual(105);
    expect(result.accrued).toBeGreaterThanOrEqual(1);

    const eligibleAcc = await adminPool.query<{ period_key: string }>(
      `SELECT period_key FROM public.subscription_split_accruals WHERE subscription_id = $1::uuid`,
      [eligibleSub.id],
    );
    expect(eligibleAcc.rows.map((r) => r.period_key)).toEqual(["2026-06-01"]);

    // Clean up the 105 synthetic paused-workspace rows so later tests don't accrue 105x12 periods
    await adminPool.query(
      `UPDATE public.subscription_splits SET auto_accrue = false WHERE workspace_id = $1::uuid`,
      [pausedWsId],
    );
  });

  it("matches browser alias tie-break across preview, persisted split DTO, and accrued personal loans (I7) and enforces 409 REVISION_CONFLICT on PUT/DELETE (I8)", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const owner = await signUp(
      app,
      "TieBreak Rev Owner",
      `i7-i8-${suffix}@tresorium.test`,
    );
    await setModules(app, owner, ["subscriptions_cards", "personal_loans"]);
    const { paymentMethodId } = await createAccountAndMethod(
      app,
      owner,
      "private",
      "I7Card",
    );

    const wsId = (
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/workspaces",
          headers: authHeaders(owner),
        })
      ).json() as { activeWorkspaceId: Id }
    ).activeWorkspaceId;
    const scopeRes = await adminPool.query<{ scope_id: Id }>(
      `SELECT scope_id FROM public.payment_methods WHERE id = $1::uuid`,
      [paymentMethodId],
    );
    const privScopeId = scopeRes.rows[0]!.scope_id;

    // Seed Participant A ("Alice") with a HIGHER UUID and Participant B ("Bob") with a LOWER UUID
    const aliceHighUuid = `ffffffff-${suffix.slice(0, 4)}-4fff-8fff-ffffffffffff`;
    const bobLowUuid = `00000000-${suffix.slice(0, 4)}-4000-8000-000000000001`;
    await adminPool.query(
      `INSERT INTO public.local_parties (
         id, workspace_id, scope_id, owner_user_id, visibility, alias
       ) VALUES
         ($1::uuid, $3::uuid, $4::uuid, $5::uuid, 'private', 'Alice'),
         ($2::uuid, $3::uuid, $4::uuid, $5::uuid, 'private', 'Bob')`,
      [aliceHighUuid, bobLowUuid, wsId, privScopeId, owner.userId],
    );

    const sub = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "OddCents Service",
      label: "OddCents 101",
      amountMinor: "101",
      nextDueOn: "2026-07-01",
    });

    // Browser preview (no UUIDs, alias-only tie-break): Alice -> 51, Bob -> 50
    const browserPreview = computeSubscriptionSplitShares({
      totalMinor: 101n,
      splitMode: "equal",
      ownerIncluded: false,
      participants: [
        { partyId: "row-1", partyAlias: "Alice" },
        { partyId: "row-2", partyAlias: "Bob" },
      ],
    });
    expect(browserPreview.shares.map((s) => s.amountMinor)).toEqual([51n, 50n]);

    // Persist split with reversed UUID ordering
    const put1 = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: false,
        dueOffsetDays: 7,
        autoAccrue: false,
        enabled: true,
        participants: [{ partyId: aliceHighUuid }, { partyId: bobLowUuid }],
      },
    });
    expect(put1.statusCode).toBe(200);
    const split1 = (
      put1.json() as {
        split: {
          revision: string;
          participants: Array<{
            partyId: string;
            partyAlias: string;
            computedShareMinor: string;
          }>;
        };
      }
    ).split;
    expect(
      split1.participants.map((p) => ({
        alias: p.partyAlias,
        share: p.computedShareMinor,
      })),
    ).toEqual([
      { alias: "Alice", share: "51" },
      { alias: "Bob", share: "50" },
    ]);

    // Accrue period -> personal_loans principals MUST also match 51 (Alice) / 50 (Bob)
    const accrueRes = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${sub.id}/split/accrue`,
      headers: writeHeaders(owner),
      payload: { periodKey: "2026-07-01" },
    });
    expect(accrueRes.statusCode).toBe(200);
    const accruedClaims = (
      accrueRes.json() as {
        claims: Array<{ partyAlias: string; principalMinor: string }>;
      }
    ).claims;
    const byAlias = Object.fromEntries(
      accruedClaims.map((c) => [c.partyAlias, c.principalMinor]),
    );
    expect(byAlias).toEqual({ Alice: "51", Bob: "50" });

    // I8: Optimistic concurrency — update with current revision succeeds, stale revision returns 409 REVISION_CONFLICT
    const put2 = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: false,
        dueOffsetDays: 10,
        autoAccrue: false,
        enabled: true,
        expectedRevision: split1.revision,
        participants: [{ partyId: aliceHighUuid }, { partyId: bobLowUuid }],
      },
    });
    expect(put2.statusCode).toBe(200);
    const split2Rev = (put2.json() as { split: { revision: string } }).split
      .revision;
    expect(BigInt(split2Rev)).toBeGreaterThan(BigInt(split1.revision));

    // Stale expectedRevision on PUT -> 409 REVISION_CONFLICT
    const stalePut = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: false,
        dueOffsetDays: 14,
        autoAccrue: false,
        enabled: true,
        expectedRevision: split1.revision,
        participants: [{ partyId: aliceHighUuid }, { partyId: bobLowUuid }],
      },
    });
    expect(stalePut.statusCode).toBe(409);
    expect((stalePut.json() as { code: string }).code).toBe("REVISION_CONFLICT");

    // Stale expectedRevision on DELETE -> 409 REVISION_CONFLICT
    const staleDel = await app.inject({
      method: "DELETE",
      url: `/api/v1/subscriptions/${sub.id}/split?expectedRevision=${split1.revision}`,
      headers: bodylessWriteHeaders(owner),
    });
    expect(staleDel.statusCode).toBe(409);
    expect((staleDel.json() as { code: string }).code).toBe("REVISION_CONFLICT");

    // Current expectedRevision on DELETE -> 204
    const okDel = await app.inject({
      method: "DELETE",
      url: `/api/v1/subscriptions/${sub.id}/split?expectedRevision=${split2Rev}`,
      headers: bodylessWriteHeaders(owner),
    });
    expect(okDel.statusCode).toBe(204);
  });

  it("recovers cursor on soft-delete+recreate (1a), preserves earlier unaccrued periods on manual future accrual (1b), and keeps empty-body manual accrue idempotent (1c)", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const owner = await signUp(
      app,
      "Cursor Residual Owner",
      `cursor-res-${suffix}@tresorium.test`,
    );
    await setModules(app, owner, ["subscriptions_cards", "personal_loans"]);
    const { paymentMethodId } = await createAccountAndMethod(
      app,
      owner,
      "private",
      "CursorCard",
    );
    const friendId = await createLocalPartyHelper(
      app,
      owner,
      "Olek",
      "private",
    );

    // 1a: Accrue Jan 31 -> soft-delete split -> recreate split -> list_due_subscription_splits discovers Feb 28 (NOT stalled on Jan 31!)
    const sub1a = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "SoftDelRecreate",
      label: "SoftDel 31st",
      amountMinor: "4000",
      nextDueOn: "2026-01-31",
      anchorDay: 31,
    });
    const put1a = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub1a.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: friendId }],
      },
    });
    expect(put1a.statusCode).toBe(200);

    const accJan = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${sub1a.id}/split/accrue`,
      headers: writeHeaders(owner),
      payload: { periodDate: "2026-01-31" },
    });
    expect(accJan.statusCode).toBe(200);
    expect((accJan.json() as { accrued: boolean }).accrued).toBe(true);

    const softDel = await app.inject({
      method: "DELETE",
      url: `/api/v1/subscriptions/${sub1a.id}/split`,
      headers: bodylessWriteHeaders(owner),
    });
    expect(softDel.statusCode).toBe(204);

    // next_accrual_on MUST be preserved on soft-delete (not wiped to NULL)
    const afterSoftDel = await adminPool.query<{ next_accrual_on: string | null }>(
      `SELECT next_accrual_on::text FROM public.subscription_splits WHERE subscription_id = $1::uuid`,
      [sub1a.id],
    );
    expect(afterSoftDel.rows[0]?.next_accrual_on).toBe("2026-02-28");

    // Recreate split (blank create with expectedSplitId: null on tombstone succeeds!)
    const recreate1a = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub1a.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        expectedSplitId: null,
        participants: [{ partyId: friendId }],
      },
    });
    expect(recreate1a.statusCode).toBe(200);

    const due1a = await workerPool.query<{
      subscription_id: Id;
      due_on: string;
    }>(
      `SELECT subscription_id, due_on::text AS due_on
       FROM app_worker.list_due_subscription_splits(500, NULL, NULL, '2026-02-28T12:00:00Z'::timestamptz)
       WHERE subscription_id = $1::uuid`,
      [sub1a.id],
    );
    expect(due1a.rows).toHaveLength(1);
    expect(due1a.rows[0]?.due_on).toBe("2026-02-28");

    // 1b: With March outstanding, manually accrue April -> next_accrual_on stays on March,
    // scheduled worker still accrues March and then advances straight past April to May!
    const sub1b = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "ManualFuture",
      label: "Manual Future 31st",
      amountMinor: "5000",
      nextDueOn: "2026-03-31",
      anchorDay: 31,
    });
    const put1b = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub1b.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: friendId }],
      },
    });
    expect(put1b.statusCode).toBe(200);

    const accApr = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${sub1b.id}/split/accrue`,
      headers: writeHeaders(owner),
      payload: { periodDate: "2026-04-30" },
    });
    expect(accApr.statusCode).toBe(200);
    expect((accApr.json() as { accrued: boolean }).accrued).toBe(true);

    const curAfterApr = await adminPool.query<{ next_accrual_on: string }>(
      `SELECT next_accrual_on::text FROM public.subscription_splits WHERE subscription_id = $1::uuid`,
      [sub1b.id],
    );
    expect(curAfterApr.rows[0]?.next_accrual_on).toBe("2026-03-31");

    resetSubscriptionSplitWorkerCursor();
    await runDueSubscriptionSplitAccruals(workerPool, {
      now: () => "2026-03-31T12:00:00.000Z",
    });

    const periods1b = await adminPool.query<{ period_key: string }>(
      `SELECT period_key FROM public.subscription_split_accruals
       WHERE subscription_id = $1::uuid
       ORDER BY period_key ASC`,
      [sub1b.id],
    );
    expect(periods1b.rows.map((r) => r.period_key)).toEqual([
      "2026-03-31",
      "2026-04-30",
    ]);

    const curAfterMar = await adminPool.query<{ next_accrual_on: string }>(
      `SELECT next_accrual_on::text FROM public.subscription_splits WHERE subscription_id = $1::uuid`,
      [sub1b.id],
    );
    expect(curAfterMar.rows[0]?.next_accrual_on).toBe("2026-05-31");

    // 1c: Two consecutive empty-body manual POST /subscriptions/:id/split/accrue with distinct idempotency keys
    // resolve to the EXACT same active billing period -> 1st accrues, 2nd returns alreadyAccrued: true (zero future receivables!)
    const sub1c = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "ManualEmptyIdem",
      label: "Manual Empty Body",
      amountMinor: "3000",
      nextDueOn: "2026-01-15",
      anchorDay: 15,
    });
    const put1c = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub1c.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: false,
        enabled: true,
        participants: [{ partyId: friendId }],
      },
    });
    expect(put1c.statusCode).toBe(200);

    const emptyCall1 = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${sub1c.id}/split/accrue`,
      headers: writeHeaders(owner),
      payload: {},
    });
    expect(emptyCall1.statusCode).toBe(200);
    const body1c1 = emptyCall1.json() as {
      accrued: boolean;
      alreadyAccrued: boolean;
      accrual: { periodKey: string };
    };
    expect(body1c1.accrued).toBe(true);
    expect(body1c1.alreadyAccrued).toBe(false);

    const emptyCall2 = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${sub1c.id}/split/accrue`,
      headers: writeHeaders(owner),
      payload: {},
    });
    expect(emptyCall2.statusCode).toBe(200);
    const body1c2 = emptyCall2.json() as {
      accrued: boolean;
      alreadyAccrued: boolean;
      accrual: { periodKey: string };
    };
    expect(body1c2.accrued).toBe(false);
    expect(body1c2.alreadyAccrued).toBe(true);
    expect(body1c2.accrual.periodKey).toBe(body1c1.accrual.periodKey);

    const count1c = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.subscription_split_accruals WHERE subscription_id = $1::uuid`,
      [sub1c.id],
    );
    expect(count1c.rows[0]?.cnt).toBe("1");

    // 1d: Future-only subscription (nextDueOn > workspace today) rejects empty-body manual accrue with 422 SPLIT_PERIOD_NOT_DUE (0 future receivables)
    const sub1dFuture = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "FutureOnlySub",
      label: "Future Only Split",
      amountMinor: "3000",
      nextDueOn: "2099-01-15",
      anchorDay: 15,
    });
    const put1d = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${sub1dFuture.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: false,
        enabled: true,
        participants: [{ partyId: friendId }],
      },
    });
    expect(put1d.statusCode).toBe(200);

    const emptyFutureRes = await app.inject({
      method: "POST",
      url: `/api/v1/subscriptions/${sub1dFuture.id}/split/accrue`,
      headers: writeHeaders(owner),
      payload: {},
    });
    expect(emptyFutureRes.statusCode).toBe(422);
    expect((emptyFutureRes.json() as { code?: string }).code).toBe(
      "SPLIT_PERIOD_NOT_DUE",
    );
    const count1d = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.subscription_split_accruals WHERE subscription_id = $1::uuid`,
      [sub1dFuture.id],
    );
    expect(count1d.rows[0]?.cnt).toBe("0");
  });

  it("excludes suspended/expired Cloud workspaces in SQL discovery (2a) and carries keyset cursor across bounded passes without starvation (2b)", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const suspOwner = await signUp(
      app,
      "SQL Suspended Owner",
      `sql-susp-${suffix}@tresorium.test`,
    );
    const skippedOwner = await signUp(
      app,
      "Bounded Skip Owner",
      `bounded-skip-${suffix}@tresorium.test`,
    );
    const tailOwner = await signUp(
      app,
      "Bounded Tail Owner",
      `bounded-tail-${suffix}@tresorium.test`,
    );

    await setModules(app, suspOwner, ["subscriptions_cards", "personal_loans"]);
    await setModules(app, skippedOwner, ["subscriptions_cards", "personal_loans"]);
    await setModules(app, tailOwner, ["subscriptions_cards", "personal_loans"]);

    const getWsId = async (u: UserSession): Promise<Id> =>
      (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/workspaces",
            headers: authHeaders(u),
          })
        ).json() as { activeWorkspaceId: Id }
      ).activeWorkspaceId;

    const skippedWsId = await getWsId(skippedOwner);

    // 2a: Mark suspOwner's account_entitlements as suspended in DB
    await adminPool.query(
      `INSERT INTO public.account_entitlements (owner_user_id, plan_code, status, revision)
       VALUES ($1::uuid, 'cloud_pro', 'suspended', 1)
       ON CONFLICT (owner_user_id) DO UPDATE SET status = 'suspended', revision = 1`,
      [suspOwner.userId],
    );

    const pmSusp = await createAccountAndMethod(app, suspOwner, "private", "SuspCard");
    const pSusp = await createLocalPartyHelper(app, suspOwner, "SuspFriend", "private");
    const subSusp = await createSubscriptionHelper(app, suspOwner, {
      paymentMethodId: pmSusp.paymentMethodId,
      payee: "SuspendedSub",
      label: "Suspended SQL Sub",
      amountMinor: "2000",
      nextDueOn: "2023-01-01",
    });
    const putSusp = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${subSusp.id}/split`,
      headers: writeHeaders(suspOwner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: pSusp }],
      },
    });
    expect(putSusp.statusCode).toBe(200);

    // SQL discovery MUST exclude the suspended workspace split directly!
    const sqlDisc = await workerPool.query<{ subscription_id: Id }>(
      `SELECT subscription_id
       FROM app_worker.list_due_subscription_splits(500, NULL, NULL, '2026-09-01T12:00:00Z'::timestamptz)
       WHERE subscription_id = $1::uuid`,
      [subSusp.id],
    );
    expect(sqlDisc.rows).toHaveLength(0);

    // 2b: Seed 3 ineligible/skipped rows (2023-02-01..03) + 1 eligible tail row (2023-02-04)
    // and run TWO consecutive bounded passes (limit: 2, maxPages: 1) starting right before 2023-02-01!
    const pmSkip = await createAccountAndMethod(app, skippedOwner, "private", "SkipCard");
    const pSkip = await createLocalPartyHelper(app, skippedOwner, "SkipFriend", "private");
    for (const dueDay of ["2023-02-01", "2023-02-02", "2023-02-03"]) {
      const s = await createSubscriptionHelper(app, skippedOwner, {
        paymentMethodId: pmSkip.paymentMethodId,
        payee: `Skip-${dueDay}`,
        label: `Skip ${dueDay}`,
        amountMinor: "2000",
        nextDueOn: dueDay,
      });
      const r = await app.inject({
        method: "PUT",
        url: `/api/v1/subscriptions/${s.id}/split`,
        headers: writeHeaders(skippedOwner),
        payload: {
          splitMode: "equal",
          ownerIncluded: true,
          dueOffsetDays: 7,
          autoAccrue: true,
          enabled: true,
          participants: [{ partyId: pSkip }],
        },
      });
      expect(r.statusCode).toBe(200);
    }

    const pmTail = await createAccountAndMethod(app, tailOwner, "private", "TailCard");
    const pTail = await createLocalPartyHelper(app, tailOwner, "TailFriend", "private");
    const subTail = await createSubscriptionHelper(app, tailOwner, {
      paymentMethodId: pmTail.paymentMethodId,
      payee: "BoundedTailEligible",
      label: "Bounded Tail Sub",
      amountMinor: "4000",
      nextDueOn: "2023-02-04",
    });
    const putTail = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${subTail.id}/split`,
      headers: writeHeaders(tailOwner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        participants: [{ partyId: pTail }],
      },
    });
    expect(putTail.statusCode).toBe(200);

    const boundedProvider = {
      async get(workspaceId: Id) {
        if (workspaceId === skippedWsId) {
          return {
            revision: 1n,
            status: "suspended" as const,
            expiresAt: null,
            graceUntil: null,
            limits: { members: null, connections: null, storageBytes: null },
          };
        }
        return {
          revision: 1n,
          status: "active" as const,
          expiresAt: null,
          graceUntil: null,
          limits: { members: null, connections: null, storageBytes: null },
        };
      },
    };

    // Pass 1 (bounded: limit=2, maxPages=1) starting at 2023-01-31 -> hits 2 skipped rows and returns nextCursor!
    resetSubscriptionSplitWorkerCursor();
    const pass1 = await runDueSubscriptionSplitAccruals(workerPool, {
      limit: 2,
      maxPages: 1,
      entitlementProvider: boundedProvider,
      now: () => "2023-02-05T12:00:00.000Z",
    });
    expect(pass1.scanned).toBe(2);
    expect(pass1.skipped).toBe(2);
    expect(pass1.accrued).toBe(0);
    expect(pass1.nextCursor).not.toBeNull();

    // Pass 2 (automatic module-level carryover cursor, NO startAfter passed!) -> scans 3rd skipped row + accrues tail row!
    const pass2 = await runDueSubscriptionSplitAccruals(workerPool, {
      limit: 2,
      maxPages: 1,
      entitlementProvider: boundedProvider,
      now: () => "2023-02-05T12:00:00.000Z",
    });
    expect(pass2.scanned).toBe(2);
    expect(pass2.skipped).toBe(1);
    expect(pass2.accrued).toBe(1);

    const tailAcc = await adminPool.query<{ period_key: string }>(
      `SELECT period_key FROM public.subscription_split_accruals WHERE subscription_id = $1::uuid`,
      [subTail.id],
    );
    expect(tailAcc.rows.map((r) => r.period_key)).toEqual(["2023-02-04"]);

    // Clean up carryover cursor for subsequent tests
    resetSubscriptionSplitWorkerCursor();
  });

  it("enforces identity-bound expectedSplitId against delete+recreate ABA and concurrent blank creates (I8)", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const owner = await signUp(
      app,
      "Identity Precondition Owner",
      `i8-id-${suffix}@tresorium.test`,
    );
    await setModules(app, owner, ["subscriptions_cards", "personal_loans"]);
    const { paymentMethodId } = await createAccountAndMethod(
      app,
      owner,
      "private",
      "I8IdCard",
    );
    const friendId = await createLocalPartyHelper(
      app,
      owner,
      "Tomek",
      "private",
    );

    // 1. Delete+recreate ABA: create split A (rev 1) -> hard-delete A -> create split B (rev 1)
    // Stale PUT/DELETE with { expectedSplitId: splitA.id, expectedRevision: "1" } MUST fail 409!
    const subAba = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "AbaSub",
      label: "ABA Service",
      amountMinor: "4000",
      nextDueOn: "2026-08-01",
    });

    const createA = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${subAba.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: false,
        enabled: true,
        expectedSplitId: null,
        participants: [{ partyId: friendId }],
      },
    });
    expect(createA.statusCode).toBe(200);
    const splitA = (createA.json() as { split: { id: Id; revision: string } }).split;
    expect(splitA.revision).toBe("1");

    // Hard-delete split A (no accruals yet)
    const delA = await app.inject({
      method: "DELETE",
      url: `/api/v1/subscriptions/${subAba.id}/split?expectedRevision=${splitA.revision}&expectedSplitId=${splitA.id}`,
      headers: bodylessWriteHeaders(owner),
    });
    expect(delA.statusCode).toBe(204);

    // Create split B (new UUID, revision resets to "1")
    const createB = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${subAba.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: false,
        dueOffsetDays: 3,
        autoAccrue: true,
        enabled: true,
        expectedSplitId: null,
        participants: [{ partyId: friendId }],
      },
    });
    expect(createB.statusCode).toBe(200);
    const splitB = (createB.json() as { split: { id: Id; revision: string } }).split;
    expect(splitB.revision).toBe("1");
    expect(splitB.id).not.toBe(splitA.id);

    // Stale PUT targeting splitA.id + rev "1" MUST fail 409 REVISION_CONFLICT (must NOT overwrite split B!)
    const stalePut = await app.inject({
      method: "PUT",
      url: `/api/v1/subscriptions/${subAba.id}/split`,
      headers: writeHeaders(owner),
      payload: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 14,
        autoAccrue: false,
        enabled: true,
        expectedSplitId: splitA.id,
        expectedRevision: splitA.revision,
        participants: [{ partyId: friendId }],
      },
    });
    expect(stalePut.statusCode).toBe(409);
    expect((stalePut.json() as { code: string }).code).toBe("REVISION_CONFLICT");

    // Stale DELETE targeting splitA.id + rev "1" MUST also fail 409 REVISION_CONFLICT
    const staleDel = await app.inject({
      method: "DELETE",
      url: `/api/v1/subscriptions/${subAba.id}/split?expectedRevision=${splitA.revision}&expectedSplitId=${splitA.id}`,
      headers: bodylessWriteHeaders(owner),
    });
    expect(staleDel.statusCode).toBe(409);
    expect((staleDel.json() as { code: string }).code).toBe("REVISION_CONFLICT");

    // Verify split B is completely untouched
    const getB = await app.inject({
      method: "GET",
      url: `/api/v1/subscriptions/${subAba.id}/split`,
      headers: authHeaders(owner),
    });
    expect(getB.statusCode).toBe(200);
    const currentB = (
      getB.json() as { split: { id: Id; dueOffsetDays: number; ownerIncluded: boolean } }
    ).split;
    expect(currentB.id).toBe(splitB.id);
    expect(currentB.dueOffsetDays).toBe(3);
    expect(currentB.ownerIncluded).toBe(false);

    // 2. Two concurrent blank creates with { expectedSplitId: null } -> 1 succeeds (200), 2nd fails (409 REVISION_CONFLICT)
    const subBlankRace = await createSubscriptionHelper(app, owner, {
      paymentMethodId,
      payee: "BlankCreateRace",
      label: "Blank Race Sub",
      amountMinor: "5000",
      nextDueOn: "2026-08-05",
    });

    const [blank1, blank2] = await Promise.all([
      app.inject({
        method: "PUT",
        url: `/api/v1/subscriptions/${subBlankRace.id}/split`,
        headers: writeHeaders(owner),
        payload: {
          splitMode: "equal",
          ownerIncluded: true,
          dueOffsetDays: 5,
          autoAccrue: false,
          enabled: true,
          expectedSplitId: null,
          participants: [{ partyId: friendId }],
        },
      }),
      app.inject({
        method: "PUT",
        url: `/api/v1/subscriptions/${subBlankRace.id}/split`,
        headers: writeHeaders(owner),
        payload: {
          splitMode: "equal",
          ownerIncluded: true,
          dueOffsetDays: 10,
          autoAccrue: true,
          enabled: true,
          expectedSplitId: null,
          participants: [{ partyId: friendId }],
        },
      }),
    ]);

    expect([blank1.statusCode, blank2.statusCode].sort((a, b) => a - b)).toEqual([
      200, 409,
    ]);
    const conflictResp = blank1.statusCode === 409 ? blank1 : blank2;
    expect((conflictResp.json() as { code: string }).code).toBe("REVISION_CONFLICT");
  });

  it("separates overdue and upcoming open receivables in GET /api/v1/personal-loans/reminders and isolates per-user blikPhone", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const userA = await signUp(
      app,
      "User A",
      `rem-a-${suffix}@tresorium.test`,
    );
    const userB = await signUp(
      app,
      "User B",
      `rem-b-${suffix}@tresorium.test`,
    );

    // Household workspace so we can verify per-user blikPhone privacy between A and B
    const createHh = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: writeHeaders(userA),
      payload: {
        name: "Reminders HH",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
    });
    expect(createHh.statusCode).toBe(201);
    const hhWsId = (createHh.json() as { workspace: { id: Id } }).workspace.id;

    await adminPool.query(
      `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
      [userB.userId],
    );
    const invRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: writeHeaders(userA, { "x-workspace-id": hhWsId }),
      payload: { email: userB.email, role: "member" },
    });
    expect(invRes.statusCode).toBe(201);
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: writeHeaders(userB),
      payload: { token: (invRes.json() as { token: string }).token },
    });
    expect(accRes.statusCode).toBe(200);

    await setModules(
      app,
      userA,
      ["household", "subscriptions_cards", "personal_loans"],
      hhWsId,
    );

    // User A sets BLIK phone with spaces/dashes -> normalized to +48500123456
    const putBlikA = await app.inject({
      method: "PUT",
      url: "/api/v1/user/preferences",
      headers: authHeaders(userA, {
        "content-type": "application/json",
        "x-workspace-id": hhWsId,
      }),
      payload: { blikPhone: "+48 500 123 456" },
    });
    expect(putBlikA.statusCode).toBe(200);
    expect((putBlikA.json() as { blikPhone: string | null }).blikPhone).toBe(
      "+48500123456",
    );

    // User B in the same household sees blikPhone: null
    const getPrefsB = await app.inject({
      method: "GET",
      url: "/api/v1/user/preferences",
      headers: authHeaders(userB, { "x-workspace-id": hhWsId }),
    });
    expect(getPrefsB.statusCode).toBe(200);
    expect((getPrefsB.json() as { blikPhone: string | null }).blikPhone).toBeNull();

    // Create claims with different due dates and kinds (asOf = 2026-05-10, windowDays = 3 -> upcoming <= 2026-05-13)
    const partyId = await createLocalPartyHelper(
      app,
      userA,
      "Kuba",
      "shared",
      hhWsId,
    );

    const createLoan = async (payload: Record<string, unknown>) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: writeHeaders(userA, { "x-workspace-id": hhWsId }),
        payload,
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { claims: Array<{ id: Id }> }).claims[0]!.id;
    };

    // 1. Overdue open receivable (due 2026-05-07 -> 3 days overdue on 2026-05-10)
    const overdueId = await createLoan({
      kind: "expense",
      visibility: "shared",
      partyId,
      principalMinor: "2500",
      ownMinor: "2500",
      currency: "PLN",
      occurredOn: "2026-05-01",
      dueOn: "2026-05-07",
      note: "Spotify May",
    });

    // 2. Upcoming open receivable with a long multibyte/emoji note (verifies label clamp & URL bounds)
    const longEmojiNote = `${"🎵🎉".repeat(90)} Concert tickets`;
    const upcomingId = await createLoan({
      kind: "lent",
      visibility: "shared",
      partyId,
      principalMinor: "4000",
      currency: "PLN",
      occurredOn: "2026-05-05",
      dueOn: "2026-05-12",
      note: longEmojiNote,
    });

    // 3. Far-future receivable (due 2026-05-20 -> outside 3-day window, excluded)
    await createLoan({
      kind: "lent",
      visibility: "shared",
      partyId,
      principalMinor: "5000",
      currency: "PLN",
      occurredOn: "2026-05-05",
      dueOn: "2026-05-20",
      note: "Later",
    });

    // 4. Borrowed liability due 2026-05-06 -> MUST be excluded
    await createLoan({
      kind: "borrowed",
      visibility: "shared",
      partyId,
      principalMinor: "3000",
      currency: "PLN",
      occurredOn: "2026-05-01",
      dueOn: "2026-05-06",
      note: "I owe Kuba",
    });

    // 5. Fully repaid overdue receivable -> MUST be excluded
    const repaidId = await createLoan({
      kind: "lent",
      visibility: "shared",
      partyId,
      principalMinor: "1500",
      currency: "PLN",
      occurredOn: "2026-05-01",
      dueOn: "2026-05-06",
      note: "Already repaid",
    });
    const cashAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(userA, { "x-workspace-id": hhWsId }),
      payload: {
        name: "Shared Cash",
        kind: "cash",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "0",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(cashAccRes.statusCode).toBe(201);
    const cashAccountId = (cashAccRes.json() as { account: { id: Id } }).account
      .id;

    const settleRes = await app.inject({
      method: "POST",
      url: "/api/v1/personal-loans/settlements",
      headers: writeHeaders(userA, { "x-workspace-id": hhWsId }),
      payload: {
        entries: [
          {
            day: "2026-05-08",
            kind: "cash",
            claimId: repaidId,
            amountMinor: "1500",
            currency: "PLN",
            cashAccountId,
          },
        ],
      },
    });
    expect(settleRes.statusCode).toBe(201);

    // Fetch reminders as User A
    const remResA = await app.inject({
      method: "GET",
      url: "/api/v1/personal-loans/reminders?asOf=2026-05-10&windowDays=3",
      headers: authHeaders(userA, { "x-workspace-id": hhWsId }),
    });
    expect(remResA.statusCode).toBe(200);
    const remA = remResA.json() as any;
    expect(remA.asOf).toBe("2026-05-10");
    expect(remA.windowDays).toBe(3);
    expect(remA.blikPhone).toBe("+48500123456");
    expect(remA.overdueCount).toBe(1);
    expect(remA.upcomingCount).toBe(1);
    expect(remA.overdue.map((i: any) => i.claimId)).toEqual([overdueId]);
    expect(remA.upcoming.map((i: any) => i.claimId)).toEqual([upcomingId]);
    expect(remA.items.map((i: any) => i.claimId)).toEqual([
      overdueId,
      upcomingId,
    ]);
    expect(remA.overdue[0].overdueDays).toBe(3);
    expect(remA.upcoming[0].overdueDays).toBe(0);
    expect((remA.upcoming[0].label as string).length).toBeLessThanOrEqual(120);
    expect(remA.upcoming[0].subject.length).toBeLessThanOrEqual(300);
    expect(remA.upcoming[0].mailtoUrl.length).toBeLessThanOrEqual(4096);
    expect(remA.overdue[0].body).toContain("+48500123456");
    expect(remA.overdue[0].whatsappUrl).toMatch(/^https:\/\/wa\.me\/\?text=/);
    expect(remA.overdue[0].smsUrl).toMatch(/^sms:\?body=/);
    expect(remA.overdue[0].mailtoUrl).toMatch(/^mailto:\?subject=/);

    // Fetch reminders as User B -> sees same shared claims, NEVER User A's blikPhone!
    const remResB = await app.inject({
      method: "GET",
      url: "/api/v1/personal-loans/reminders?asOf=2026-05-10&windowDays=3",
      headers: authHeaders(userB, { "x-workspace-id": hhWsId }),
    });
    expect(remResB.statusCode).toBe(200);
    const remB = remResB.json() as any;
    expect(remB.blikPhone).toBeNull();
    expect(remB.overdue[0].body).not.toContain("+48500123456");

    // Card PAN in blikPhone is rejected (422) and null clears blikPhone cleanly
    const panRes = await app.inject({
      method: "PUT",
      url: "/api/v1/user/preferences",
      headers: authHeaders(userA, {
        "content-type": "application/json",
        "x-workspace-id": hhWsId,
      }),
      payload: { blikPhone: "4111 1111 1111 1111" },
    });
    expect(panRes.statusCode).toBe(422);

    const clearRes = await app.inject({
      method: "PUT",
      url: "/api/v1/user/preferences",
      headers: authHeaders(userA, {
        "content-type": "application/json",
        "x-workspace-id": hhWsId,
      }),
      payload: { blikPhone: null },
    });
    expect(clearRes.statusCode).toBe(200);
    expect((clearRes.json() as { blikPhone: string | null }).blikPhone).toBeNull();
  });
});
