import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import { EXPORTABLE_TABLES, exportAll } from "../../apps/api/src/export.js";
import {
  acceptInbox,
  acceptInboxDetailed,
  type InboxState,
} from "../../apps/api/src/inboxBookings.js";
import {
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import {
  enqueueJob,
  INBOX_EXPIRE_JOB_KIND,
  runJobWithResult,
} from "../../apps/api/src/jobs.js";
import {
  planRestore,
  RESTORE_SECTIONS,
  restoreArchive,
} from "../../apps/api/src/restore.js";
import { blockers } from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  buildOpenApiDocument,
  serializeOpenApiDocument,
} from "../../packages/contracts/src/index.js";
import {
  balance,
  type Ctx,
  NotFoundError,
  type PriceProvider,
  post,
  type Quote,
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

const IDENTITY_PLN_FX: Quote = {
  instrument: "PLN/PLN",
  currency: "PLN",
  value: { n: 1n, d: 1n },
  at: "2026-12-15T12:00:00.000Z",
  source: "identity",
  basis: "fixing",
};

async function collectZipBytes(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

describe("M3v2-20 · Post accepted inbox once, reject/expiry without ledger writes, shared 404, M2 share & reconciliation foundation", () => {
  const ORIGIN = "http://localhost:3500";
  const RP_ID = "localhost";

  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(42);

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
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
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
    jar: CookieJar;
    csrfToken: string;
    workspaceId: string;
    ctx: Ctx;
  }> {
    const email = `${label}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Tr3s0rium!M3v220-${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "user-agent": `TresoriumInboxBookingTest/${label}`,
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
      headers: { cookie: jar.header() },
    });
    expect(csrfRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(csrfRes.headers));
    const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;

    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: jar.header() },
    });
    expect(prefsRes.statusCode).toBe(200);
    const workspaceId = (prefsRes.json() as { workspaceId: string }).workspaceId;

    return {
      userId,
      email,
      jar,
      csrfToken,
      workspaceId,
      ctx: {
        workspace_id: workspaceId,
        user_id: userId,
        role: "owner",
      },
    };
  }

  async function enableModules(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string; workspaceId: string },
    modules: readonly string[],
  ): Promise<void> {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": user.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { enabledModules: [...modules] },
    });
    expect(res.statusCode).toBe(200);
  }

  async function createAccount(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string },
    params: {
      name: string;
      visibility: "private" | "shared";
      openingBalanceMinor: string;
      currency?: string;
    },
  ): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        name: params.name,
        kind: "checking",
        currency: params.currency ?? "PLN",
        visibility: params.visibility,
        openingBalanceMinor: params.openingBalanceMinor,
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { account: { id: string } }).account.id;
  }

  async function createInboxToken(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string; workspaceId: string },
    source: string,
  ): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": user.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: `Inbox token ${source}`,
        scopes: ["write:inbox"],
        inboxSource: source,
        expiresInDays: 30,
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { token: string }).token;
  }

  async function createRegularPat(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string; workspaceId: string },
  ): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": user.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "Regular Tx PAT",
        scopes: ["read:transactions", "write:transactions"],
        expiresInDays: 30,
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { token: string }).token;
  }

  async function putAlias(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string },
    alias: string,
    accountId: string,
  ): Promise<void> {
    const res = await app.inject({
      method: "PUT",
      url: `/api/v1/inbox/aliases/${alias}`,
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { accountId },
    });
    expect(res.statusCode).toBe(200);
  }

  async function sendWebhook(
    app: Awaited<ReturnType<typeof buildServer>>,
    inboxToken: string,
    payload: {
      amountMinor: string;
      currency: string;
      occurredAt: string;
      merchant: string;
      accountAlias: string;
      source: string;
      externalEventId: string;
    },
  ): Promise<void> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/inbox",
      headers: {
        authorization: `Bearer ${inboxToken}`,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload,
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ accepted: true });
  }

  it("keeps balance 10000n on pending webhook, posts strictly once on double accept (5701n, 1 posted tx), keeps reject & expiry write-free, rejects foreign shared with 404, enforces session-only PAT isolation, and supports rules, PATCH, prior bank match, M2 share, and rollback blocker", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });

    try {
      const ownerA = await signUpUser(app, "owner-a");
      const ownerD = await signUpUser(app, "owner-d");

      await enableModules(app, ownerA, ["inbox", "household"]);
      await enableModules(app, ownerD, ["inbox"]);

      const privAccId = await createAccount(app, ownerA, {
        name: "Karta osobista",
        visibility: "private",
        openingBalanceMinor: "10000",
      });
      const sharedAccId = await createAccount(app, ownerA, {
        name: "Konto wspólne domowe",
        visibility: "shared",
        openingBalanceMinor: "50000",
      });
      const foreignSharedAccId = await createAccount(app, ownerD, {
        name: "Foreign Shared Account",
        visibility: "shared",
        openingBalanceMinor: "90000",
      });

      // Create private category + rule for Biedronka so GET /inbox suggests it
      const catRes = await app.inject({
        method: "POST",
        url: "/api/v1/categories",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          name: "Zakupy spożywcze",
          kind: "expense",
          visibility: "private",
        },
      });
      expect(catRes.statusCode).toBe(201);
      const groceriesCategoryId = (
        catRes.json() as { category: { id: string } }
      ).category.id;

      const ruleRes = await app.inject({
        method: "POST",
        url: "/api/v1/rules",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          name: "Biedronka rule",
          visibility: "private",
          priority: 10,
          categoryId: groceriesCategoryId,
          filters: { payee: "Biedronka" },
        },
      });
      expect(ruleRes.statusCode).toBe(201);

      await putAlias(app, ownerA, "personal-card", privAccId);
      const inboxToken = await createInboxToken(
        app,
        ownerA,
        "android_notification",
      );

      // 1. Send webhook event (-4299 PLN, Biedronka) -> strictly pending, balance STILL 10000n!
      await sendWebhook(app, inboxToken, {
        amountMinor: "-4299",
        currency: "PLN",
        occurredAt: "2026-12-15T12:34:00.000Z",
        merchant: "Biedronka",
        accountAlias: "personal-card",
        source: "android_notification",
        externalEventId: "evt-biedronka-1",
      });

      const balanceAfterPending = await withScope(
        ownerA.ctx,
        (tx) => balance(tx, privAccId, "2026-12-31"),
        { pool: appPool },
      );
      expect(balanceAfterPending.minor).toBe(10000n);

      const txCountAfterPending = await withScope(
        ownerA.ctx,
        async (tx) => {
          const r = await tx.client.query<{ cnt: string }>(
            "SELECT count(*)::text AS cnt FROM public.transactions WHERE account_id = $1::uuid",
            [privAccId],
          );
          return Number(r.rows[0]!.cnt);
        },
        { pool: appPool },
      );
      expect(txCountAfterPending).toBe(0);

      // 2. Session-only GET /api/v1/inbox returns pending event + rule suggestion; BOTH write:inbox PAT AND regular tx PAT get 403!
      const regularPat = await createRegularPat(app, ownerA);
      for (const pat of [inboxToken, regularPat]) {
        const patGetRes = await app.inject({
          method: "GET",
          url: "/api/v1/inbox",
          headers: { authorization: `Bearer ${pat}` },
        });
        expect(patGetRes.statusCode).toBe(403);
      }

      const listRes = await app.inject({
        method: "GET",
        url: "/api/v1/inbox",
        headers: { cookie: ownerA.jar.header() },
      });
      expect(listRes.statusCode).toBe(200);
      const listBody = listRes.json() as {
        events: Array<{
          id: string;
          state: InboxState;
          merchant: string;
          amountMinor: string;
          revision: string;
          suggestedCategoryId: string | null;
          suggestedCategoryName: string | null;
        }>;
        pendingCount: number;
      };
      expect(listBody.pendingCount).toBe(1);
      expect(listBody.events).toHaveLength(1);
      const evt1 = listBody.events[0]!;
      expect(evt1.state).toBe("pending");
      expect(evt1.suggestedCategoryId).toBe(groceriesCategoryId);
      expect(evt1.suggestedCategoryName).toBe("Zakupy spożywcze");

      // write:inbox PAT MUST NOT be able to PATCH, accept, or reject
      for (const req of [
        {
          method: "PATCH" as const,
          url: `/api/v1/inbox/${evt1.id}`,
          payload: { revision: evt1.revision, merchant: "Hack" },
        },
        {
          method: "POST" as const,
          url: `/api/v1/inbox/${evt1.id}/accept`,
          payload: { revision: evt1.revision, accountId: privAccId },
        },
        {
          method: "POST" as const,
          url: `/api/v1/inbox/${evt1.id}/reject`,
          payload: { revision: evt1.revision },
        },
      ]) {
        const res = await app.inject({
          method: req.method,
          url: req.url,
          headers: {
            authorization: `Bearer ${inboxToken}`,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: req.payload,
        });
        expect(res.statusCode).toBe(403);
      }

      // 3. Target foreign shared account without permission -> 404 (both domain call & HTTP)
      await expect(
        withScope(
          ownerA.ctx,
          (tx) =>
            acceptInbox(
              tx,
              ownerA.ctx,
              evt1.id,
              foreignSharedAccId,
              BigInt(evt1.revision),
              IDENTITY_PLN_FX,
            ),
          { pool: appPool },
        ),
      ).rejects.toBeInstanceOf(NotFoundError);

      const foreignAcceptRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${evt1.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: evt1.revision,
          accountId: foreignSharedAccId,
        },
      });
      expect(foreignAcceptRes.statusCode).toBe(404);

      // Balance still 10000n after rejected foreign shared attempt
      const balStillPending = await withScope(
        ownerA.ctx,
        (tx) => balance(tx, privAccId, "2026-12-31"),
        { pool: appPool },
      );
      expect(balStillPending.minor).toBe(10000n);

      // 4. Accept TWICE -> balance MUST be 5701n and strictly 1 posted transaction (source='inbox', awaiting_bank)
      const firstAccept = await withScope(
        ownerA.ctx,
        (tx) =>
          acceptInbox(
            tx,
            ownerA.ctx,
            evt1.id,
            privAccId,
            BigInt(evt1.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );
      expect(firstAccept.state).toBe("accepted");
      expect(firstAccept.transactionId).toBeTruthy();

      const secondAccept = await withScope(
        ownerA.ctx,
        (tx) =>
          acceptInbox(
            tx,
            ownerA.ctx,
            evt1.id,
            privAccId,
            BigInt(evt1.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );
      expect(secondAccept.state).toBe("accepted");
      expect(secondAccept.transactionId).toBe(firstAccept.transactionId);

      // Also HTTP double-accept with a brand new Idempotency-Key -> still 1 posted tx!
      const httpSecondAccept = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${evt1.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: evt1.revision,
          accountId: privAccId,
        },
      });
      expect(httpSecondAccept.statusCode).toBe(200);
      expect(
        (httpSecondAccept.json() as { transactionId: string }).transactionId,
      ).toBe(firstAccept.transactionId);

      const balAfterDoubleAccept = await withScope(
        ownerA.ctx,
        (tx) => balance(tx, privAccId, "2026-12-31"),
        { pool: appPool },
      );
      expect(balAfterDoubleAccept.minor).toBe(5701n);

      const postedState = await withScope(
        ownerA.ctx,
        async (tx) => {
          const txRows = await tx.client.query<{
            id: string;
            status: string;
            source: string;
            category_id: string | null;
          }>(
            "SELECT id, status, source, category_id FROM public.transactions WHERE account_id = $1::uuid",
            [privAccId],
          );
          const bookingRows = await tx.client.query<{
            id: string;
            transaction_id: string;
            event_id: string | null;
            booking_ref: string;
            reconciliation_state: string;
            settled_on: string | null;
          }>(
            "SELECT id, transaction_id, event_id, booking_ref, reconciliation_state, settled_on::text AS settled_on FROM public.inbox_bookings WHERE transaction_id = $1::uuid",
            [firstAccept.transactionId],
          );
          return { txs: txRows.rows, bookings: bookingRows.rows };
        },
        { pool: appPool },
      );
      expect(postedState.txs).toHaveLength(1);
      expect(postedState.txs[0]!.status).toBe("posted");
      expect(postedState.txs[0]!.source).toBe("inbox");
      expect(postedState.txs[0]!.category_id).toBe(groceriesCategoryId);
      expect(postedState.bookings).toHaveLength(1);
      expect(postedState.bookings[0]!.reconciliation_state).toBe("awaiting_bank");
      expect(postedState.bookings[0]!.settled_on).toBeNull();
      expect(postedState.bookings[0]!.event_id).toBe(evt1.id);
      expect(postedState.bookings[0]!.booking_ref).not.toBe(evt1.id);
      expect(postedState.bookings[0]!.booking_ref).not.toBe(
        firstAccept.transactionId,
      );

      // Also verify concurrent double-accept race posts strictly once!
      await sendWebhook(app, inboxToken, {
        amountMinor: "-700",
        currency: "PLN",
        occurredAt: "2026-12-15T13:00:00.000Z",
        merchant: "Race Coffee",
        accountAlias: "personal-card",
        source: "android_notification",
        externalEventId: "evt-race-1",
      });
      const raceList = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox",
          headers: { cookie: ownerA.jar.header() },
        })
      ).json() as { events: Array<{ id: string; revision: string }> };
      const raceEvt = raceList.events[0]!;
      const [raceA, raceB] = await Promise.all([
        withScope(
          ownerA.ctx,
          (tx) =>
            acceptInbox(
              tx,
              ownerA.ctx,
              raceEvt.id,
              privAccId,
              BigInt(raceEvt.revision),
              IDENTITY_PLN_FX,
            ),
          { pool: appPool },
        ),
        withScope(
          ownerA.ctx,
          (tx) =>
            acceptInbox(
              tx,
              ownerA.ctx,
              raceEvt.id,
              privAccId,
              BigInt(raceEvt.revision),
              IDENTITY_PLN_FX,
            ),
          { pool: appPool },
        ),
      ]);
      expect(raceA.state).toBe("accepted");
      expect(raceB.state).toBe("accepted");
      expect(raceA.transactionId).toBe(raceB.transactionId);

      // 5. Reject without ledger writes
      await sendWebhook(app, inboxToken, {
        amountMinor: "-1500",
        currency: "PLN",
        occurredAt: "2026-12-15T14:00:00.000Z",
        merchant: "Zabka",
        accountAlias: "personal-card",
        source: "android_notification",
        externalEventId: "evt-reject-1",
      });
      const listBeforeReject = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox",
          headers: { cookie: ownerA.jar.header() },
        })
      ).json() as { events: Array<{ id: string; revision: string }> };
      const rejectEvt = listBeforeReject.events[0]!;

      const rejectRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${rejectEvt.id}/reject`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { revision: rejectEvt.revision },
      });
      expect(rejectRes.statusCode).toBe(200);
      expect((rejectRes.json() as { state: string }).state).toBe("rejected");

      // Balance unchanged (5701n - 700n = 5001n)
      const balAfterReject = await withScope(
        ownerA.ctx,
        (tx) => balance(tx, privAccId, "2026-12-31"),
        { pool: appPool },
      );
      expect(balAfterReject.minor).toBe(5001n);

      // 6. Expiry job expires ONLY overdue pending rows, ZERO ledger writes, preserves accepted & non-overdue pending
      await sendWebhook(app, inboxToken, {
        amountMinor: "-2000",
        currency: "PLN",
        occurredAt: "2026-12-15T15:00:00.000Z",
        merchant: "Overdue Cafe",
        accountAlias: "personal-card",
        source: "android_notification",
        externalEventId: "evt-overdue-1",
      });
      await sendWebhook(app, inboxToken, {
        amountMinor: "-1100",
        currency: "PLN",
        occurredAt: "2026-12-15T16:00:00.000Z",
        merchant: "Fresh Bakery",
        accountAlias: "personal-card",
        source: "android_notification",
        externalEventId: "evt-fresh-1",
      });

      const overdueInfo = await withScope(
        ownerA.ctx,
        async (tx) => {
          const r = await tx.client.query<{ id: string; scope_id: string }>(
            `UPDATE public.inbox_events
             SET expires_at = created_at + interval '1 millisecond'
             WHERE external_event_id = 'evt-overdue-1'
             RETURNING id, scope_id`,
          );
          return r.rows[0]!;
        },
        { pool: appPool },
      );

      // Ensure clock is past created_at + 1ms
      await new Promise((r) => setTimeout(r, 25));

      const expireJob = await withScope(
        ownerA.ctx,
        (tx) =>
          enqueueJob(
            INBOX_EXPIRE_JOB_KIND,
            overdueInfo.scope_id,
            "2026-12-15T17",
            { tx, visibility: "private" },
          ),
        { pool: appPool },
      );
      const expireRun = await runJobWithResult(expireJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(expireRun.outcome).toBe("completed");

      const statesAfterExpire = await withScope(
        ownerA.ctx,
        async (tx) => {
          const r = await tx.client.query<{
            external_event_id: string;
            state: string;
          }>(
            "SELECT external_event_id, state FROM public.inbox_events ORDER BY external_event_id ASC",
          );
          return Object.fromEntries(
            r.rows.map((row) => [row.external_event_id, row.state]),
          );
        },
        { pool: appPool },
      );
      expect(statesAfterExpire["evt-biedronka-1"]).toBe("accepted");
      expect(statesAfterExpire["evt-reject-1"]).toBe("rejected");
      expect(statesAfterExpire["evt-overdue-1"]).toBe("expired");
      expect(statesAfterExpire["evt-fresh-1"]).toBe("pending");

      // Balance still 5001n after expiry
      const balAfterExpire = await withScope(
        ownerA.ctx,
        (tx) => balance(tx, privAccId, "2026-12-31"),
        { pool: appPool },
      );
      expect(balAfterExpire.minor).toBe(5001n);

      // 7. PATCH edit + explicit shared account booking (event_id IS NULL in shared inbox_bookings, zero notification leak!)
      const freshList = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox",
          headers: { cookie: ownerA.jar.header() },
        })
      ).json() as { events: Array<{ id: string; revision: string }> };
      const freshEvt = freshList.events[0]!;

      const patchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/inbox/${freshEvt.id}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: freshEvt.revision,
          merchant: "Fresh Bakery Edited",
          amountMinor: "-1200",
        },
      });
      expect(patchRes.statusCode).toBe(200);
      const patchedRevision = (
        patchRes.json() as { event: { revision: string } }
      ).event.revision;

      const sharedAcceptRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${freshEvt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: patchedRevision,
          accountId: sharedAccId,
        },
      });
      expect(sharedAcceptRes.statusCode).toBe(200);
      const sharedAcceptBody = sharedAcceptRes.json() as {
        state: string;
        transactionId: string;
        bookingId: string;
      };
      expect(sharedAcceptBody.state).toBe("accepted");

      const sharedBookingCheck = await withScope(
        ownerA.ctx,
        async (tx) => {
          const b = await tx.client.query<{
            visibility: string;
            event_id: string | null;
            booking_ref: string;
            reconciliation_state: string;
          }>(
            "SELECT visibility, event_id, booking_ref, reconciliation_state FROM public.inbox_bookings WHERE id = $1::uuid",
            [sharedAcceptBody.bookingId],
          );
          const e = await tx.client.query<{ booking_ref: string | null }>(
            "SELECT booking_ref FROM public.inbox_events WHERE id = $1::uuid",
            [freshEvt.id],
          );
          return { booking: b.rows[0]!, eventBookingRef: e.rows[0]!.booking_ref };
        },
        { pool: appPool },
      );
      expect(sharedBookingCheck.booking.visibility).toBe("shared");
      expect(sharedBookingCheck.booking.event_id).toBeNull();
      expect(sharedBookingCheck.booking.reconciliation_state).toBe(
        "awaiting_bank",
      );
      expect(sharedBookingCheck.booking.booking_ref).toBe(
        sharedBookingCheck.eventBookingRef,
      );

      // 8. Prior bank transaction check BEFORE post: links existing bank tx without duplicate deduction!
      const priorBankTxId = await withScope(
        ownerA.ctx,
        (tx) =>
          post(
            tx,
            privAccId,
            {
              booked: "2026-12-16",
              occurred: "2026-12-15",
              amount: { minor: -3150n, currency: "PLN" },
              payee: "Lidl Sklep 12",
              title: "Zakupy",
              sourceId: "bank-lidl-001",
            },
            IDENTITY_PLN_FX,
            { source: "bank_sync" },
          ),
        { pool: appPool },
      );

      await sendWebhook(app, inboxToken, {
        amountMinor: "-3150",
        currency: "PLN",
        occurredAt: "2026-12-15T18:00:00.000Z",
        merchant: "Lidl",
        accountAlias: "personal-card",
        source: "android_notification",
        externalEventId: "evt-lidl-match-1",
      });

      const listWithMatch = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox",
          headers: { cookie: ownerA.jar.header() },
        })
      ).json() as {
        events: Array<{
          id: string;
          revision: string;
          existingMatches: Array<{ transactionId: string }>;
        }>;
      };
      const orlenEvt = listWithMatch.events[0]!;
      expect(
        orlenEvt.existingMatches.map((m) => m.transactionId),
      ).toContain(priorBankTxId);

      const matchAccept = await withScope(
        ownerA.ctx,
        (tx) =>
          acceptInbox(
            tx,
            ownerA.ctx,
            orlenEvt.id,
            privAccId,
            BigInt(orlenEvt.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );
      expect(matchAccept.state).toBe("matched");
      expect(matchAccept.transactionId).toBe(priorBankTxId);

      // Balance is 5001n - 3150n = 1851n (NO duplicate deduction!)
      const balAfterPriorMatch = await withScope(
        ownerA.ctx,
        (tx) => balance(tx, privAccId, "2026-12-31"),
        { pool: appPool },
      );
      expect(balAfterPriorMatch.minor).toBe(1851n);

      // 8b. Ambiguous pre-existing bank transactions (two identical purchases same day) -> review_required without duplicate post, then explicit link -> matched!
      const dupBankTx1 = await withScope(
        ownerA.ctx,
        (tx) =>
          post(
            tx,
            privAccId,
            {
              booked: "2026-12-17",
              occurred: "2026-12-17",
              amount: { minor: -999n, currency: "PLN" },
              payee: "Kawiarnia Nero",
              title: "Kawa",
              sourceId: "bank-nero-1",
            },
            IDENTITY_PLN_FX,
            { source: "bank_sync" },
          ),
        { pool: appPool },
      );
      await withScope(
        ownerA.ctx,
        (tx) =>
          post(
            tx,
            privAccId,
            {
              booked: "2026-12-17",
              occurred: "2026-12-17",
              amount: { minor: -999n, currency: "PLN" },
              payee: "Kawiarnia Nero",
              title: "Kawa",
              sourceId: "bank-nero-2",
            },
            IDENTITY_PLN_FX,
            { source: "bank_sync" },
          ),
        { pool: appPool },
      );

      await sendWebhook(app, inboxToken, {
        amountMinor: "-999",
        currency: "PLN",
        occurredAt: "2026-12-17T10:00:00.000Z",
        merchant: "Kawiarnia Nero",
        accountAlias: "personal-card",
        source: "android_notification",
        externalEventId: "evt-nero-ambig-1",
      });
      const ambigList = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox",
          headers: { cookie: ownerA.jar.header() },
        })
      ).json() as {
        events: Array<{
          id: string;
          revision: string;
          existingMatches: Array<{ transactionId: string }>;
        }>;
      };
      const ambigEvt = ambigList.events[0]!;
      expect(ambigEvt.existingMatches.length).toBe(2);

      const ambigResult = await withScope(
        ownerA.ctx,
        (tx) =>
          acceptInbox(
            tx,
            ownerA.ctx,
            ambigEvt.id,
            privAccId,
            BigInt(ambigEvt.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );
      expect(ambigResult).toEqual({
        state: "review_required",
        transactionId: null,
      });

      const resolvedAmbigRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${ambigEvt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: String(BigInt(ambigEvt.revision) + 1n),
          accountId: privAccId,
          linkExistingTransactionId: dupBankTx1,
        },
      });
      expect(resolvedAmbigRes.statusCode).toBe(200);
      expect(
        (resolvedAmbigRes.json() as { state: string; transactionId: string }),
      ).toMatchObject({ state: "matched", transactionId: dupBankTx1 });

      // 9. Selective M2 sharing when accepting to a private account
      await sendWebhook(app, inboxToken, {
        amountMinor: "-551",
        currency: "PLN",
        occurredAt: "2026-12-16T09:00:00.000Z",
        merchant: "Apteka",
        accountAlias: "personal-card",
        source: "android_notification",
        externalEventId: "evt-m2-share-1",
      });
      const listForM2 = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox",
          headers: { cookie: ownerA.jar.header() },
        })
      ).json() as { events: Array<{ id: string; revision: string }> };
      const m2Evt = listForM2.events[0]!;

      const m2AcceptRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${m2Evt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: m2Evt.revision,
          accountId: privAccId,
          shareToHousehold: true,
          shareLabel: "Apteka wspólna",
        },
      });
      expect(m2AcceptRes.statusCode).toBe(200);
      const m2AcceptBody = m2AcceptRes.json() as {
        state: string;
        transactionId: string;
        sharedSettlementId: string | null;
      };
      expect(m2AcceptBody.state).toBe("accepted");
      expect(m2AcceptBody.sharedSettlementId).toBeTruthy();

      // 10. Rollback blocker protects inbox_bookings even when inbox module is disabled!
      // And disabling inbox cancels inbox.expire job with module_disabled and blocks GET /api/v1/inbox with 403!
      await enableModules(app, ownerA, ["household"]);
      const disabledGetRes = await app.inject({
        method: "GET",
        url: "/api/v1/inbox",
        headers: { cookie: ownerA.jar.header() },
      });
      expect(disabledGetRes.statusCode).toBe(403);

      const disabledExpireJob = await withScope(
        ownerA.ctx,
        (tx) =>
          enqueueJob(
            INBOX_EXPIRE_JOB_KIND,
            overdueInfo.scope_id,
            "2026-12-16T18",
            { tx, visibility: "private" },
          ),
        { pool: appPool },
      );
      const disabledExpireRun = await runJobWithResult(disabledExpireJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(disabledExpireRun.outcome).toBe("cancelled");
      expect(disabledExpireRun.cancelReason).toBe("module_disabled");

      const blockerMap = await withScope(
        ownerA.ctx,
        (tx) => blockers(tx, [firstAccept.transactionId!, priorBankTxId]),
        { pool: appPool },
      );
      expect(blockerMap.get(firstAccept.transactionId!)).toContain(
        "LINKED_INBOX_BOOKING",
      );
      expect(blockerMap.get(priorBankTxId)).toContain("LINKED_INBOX_BOOKING");
    } finally {
      await app.close();
    }
  });

  it("enforces booking_confirmations append-only & review_required invariants, round-trips inbox_bookings + booking_confirmations (excluding page_ref) through export/restore, and passes OpenAPI + EN/PL parity", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });

    try {
      const sourceUser = await signUpUser(app, "export-src");
      const targetUser = await signUpUser(app, "restore-dst");
      await enableModules(app, sourceUser, ["inbox"]);

      const privAccId = await createAccount(app, sourceUser, {
        name: "Export Private",
        visibility: "private",
        openingBalanceMinor: "10000",
      });
      await putAlias(app, sourceUser, "export-card", privAccId);
      const inboxToken = await createInboxToken(
        app,
        sourceUser,
        "android_notification",
      );

      await sendWebhook(app, inboxToken, {
        amountMinor: "-4299",
        currency: "PLN",
        occurredAt: "2026-12-15T12:34:00.000Z",
        merchant: "Biedronka",
        accountAlias: "export-card",
        source: "android_notification",
        externalEventId: "evt-export-1",
      });

      const listBody = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox",
          headers: { cookie: sourceUser.jar.header() },
        })
      ).json() as { events: Array<{ id: string; revision: string }> };
      const evt = listBody.events[0]!;

      const acceptRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${evt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: sourceUser.jar.header(),
          "x-csrf-token": sourceUser.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { revision: evt.revision, accountId: privAccId },
      });
      expect(acceptRes.statusCode).toBe(200);
      const { transactionId, bookingId } = acceptRes.json() as {
        transactionId: string;
        bookingId: string;
      };

      // Insert a review_required confirmation (transaction_id NULL, page_ref operational cursor)
      // and then resolve it with an appended confirmed row pointing to booking_id + transaction_id!
      const confIds = await withScope(
        sourceUser.ctx,
        async (tx) => {
          const scopeRes = await tx.client.query<{ scope_id: string }>(
            "SELECT scope_id FROM public.accounts WHERE id = $1::uuid",
            [privAccId],
          );
          const scopeId = scopeRes.rows[0]!.scope_id;

          const revRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, account_id, source, source_ref, state,
               row_ref, page_ref, bank_row_version, bank_row_payload
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               NULL, $4::uuid, 'enable_banking', 'psd2-ref-1', 'review_required',
               'row-1', 'opaque-page-cursor-secret-99', 1,
               '{"booked":"2026-12-16","occurred":"2026-12-15","amountMinor":"-4299","currency":"PLN","payee":"Biedronka","title":"Zakupy","sourceId":"psd2-ref-1"}'::jsonb
             )
             RETURNING id`,
            [sourceUser.workspaceId, scopeId, sourceUser.userId, privAccId],
          );
          const reviewId = revRes.rows[0]!.id;

          const resRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, booking_id, account_id, source, source_ref, state,
               row_ref, resolves_confirmation_id
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, $5::uuid, $6::uuid, 'enable_banking', 'psd2-ref-1', 'confirmed',
               'row-1', $7::uuid
             )
             RETURNING id`,
            [
              sourceUser.workspaceId,
              scopeId,
              sourceUser.userId,
              transactionId,
              bookingId,
              privAccId,
              reviewId,
            ],
          );
          return { reviewId, resolvedId: resRes.rows[0]!.id };
        },
        { pool: appPool },
      );
      expect(confIds.reviewId).toBeTruthy();
      expect(confIds.resolvedId).toBeTruthy();

      // Export and restore into fresh target workspace; page_ref MUST NOT be exported and restores as NULL
      const exportStream = exportAll(sourceUser.ctx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        keyring,
      });
      const zipBytes = await collectZipBytes(exportStream);

      const plan = await planRestore(targetUser.ctx, zipBytes, {
        pool: appPool,
      });
      expect(plan.counts.inbox_bookings).toBe(1);
      expect(plan.counts.booking_confirmations).toBe(2);

      await withScope(
        targetUser.ctx,
        (tx) =>
          restoreArchive(tx, targetUser.ctx, zipBytes, plan.digest, {
            keyring,
          }),
        { pool: appPool },
      );

      const restoredCheck = await withScope(
        targetUser.ctx,
        async (tx) => {
          const bookings = await tx.client.query<{
            id: string;
            reconciliation_state: string;
            booking_ref: string;
          }>("SELECT id, reconciliation_state, booking_ref FROM public.inbox_bookings");
          const events = await tx.client.query<{
            booking_ref: string | null;
          }>("SELECT booking_ref FROM public.inbox_events");
          const confs = await tx.client.query<{
            state: string;
            page_ref: string | null;
            booking_id: string | null;
            resolves_confirmation_id: string | null;
          }>(
            "SELECT state, page_ref, booking_id, resolves_confirmation_id FROM public.booking_confirmations ORDER BY state ASC",
          );
          return {
            bookings: bookings.rows,
            events: events.rows,
            confs: confs.rows,
          };
        },
        { pool: appPool },
      );

      expect(restoredCheck.bookings).toHaveLength(1);
      expect(restoredCheck.bookings[0]!.reconciliation_state).toBe(
        "awaiting_bank",
      );
      expect(restoredCheck.events[0]!.booking_ref).toBe(
        restoredCheck.bookings[0]!.booking_ref,
      );
      expect(restoredCheck.confs).toHaveLength(2);
      expect(restoredCheck.confs.every((c) => c.page_ref === null)).toBe(true);
      expect(
        restoredCheck.confs.some(
          (c) => c.state === "confirmed" && c.booking_id === restoredCheck.bookings[0]!.id && c.resolves_confirmation_id !== null,
        ),
      ).toBe(true);

      // Export & Restore registry ordering + no page_ref in EXPORTABLE_TABLES
      const exportNames = EXPORTABLE_TABLES.map((t) => t.tableName);
      expect(exportNames).toContain("inbox_bookings");
      const bcDef = EXPORTABLE_TABLES.find(
        (t) => t.tableName === "booking_confirmations",
      )!;
      expect(bcDef.columns.map((c) => c.name)).not.toContain("page_ref");
      expect(bcDef.columns.map((c) => c.name)).toContain("booking_id");

      const restoreNames = RESTORE_SECTIONS.map((s) => s.tableName);
      expect(restoreNames.indexOf("transactions")).toBeLessThan(
        restoreNames.indexOf("inbox_bookings"),
      );
      expect(restoreNames.indexOf("inbox_events")).toBeLessThan(
        restoreNames.indexOf("inbox_bookings"),
      );
      expect(restoreNames.indexOf("inbox_bookings")).toBeLessThan(
        restoreNames.indexOf("booking_confirmations"),
      );

      // EN/PL parity & OpenAPI parity
      expect(() => assertM3v2Namespaces()).not.toThrow();
      const enInbox = loadWebLocaleNamespaces("en").inbox as Record<
        string,
        unknown
      >;
      const plInbox = loadWebLocaleNamespaces("pl").inbox as Record<
        string,
        unknown
      >;
      expect(enInbox.inbox).toBeDefined();
      expect(plInbox.inbox).toBeDefined();

      const repoRoot = path.resolve(import.meta.dirname, "../..");
      const generated = buildOpenApiDocument();
      expect(generated.paths["/api/v1/inbox"]?.get).toBeDefined();
      expect(generated.paths["/api/v1/inbox/{id}"]?.patch).toBeDefined();
      expect(generated.paths["/api/v1/inbox/{id}/accept"]?.post).toBeDefined();
      expect(generated.paths["/api/v1/inbox/{id}/reject"]?.post).toBeDefined();
      expect(generated.paths["/api/v1/inbox"]?.get?.security).toEqual([
        { cookieSession: [] },
      ]);
      expect(
        generated.paths["/api/v1/inbox/{id}/accept"]?.post?.security,
      ).toEqual([{ cookieSession: [] }]);

      const committedRaw = await fs.readFile(
        path.join(repoRoot, "packages/contracts/openapi.json"),
        "utf8",
      );
      expect(committedRaw).toBe(serializeOpenApiDocument(generated));
    } finally {
      await app.close();
    }
  });

  it("enforces reconcile advisory lock serialization, prepared FX validation & skip rules, direct void + restore guards on inbox_bookings, and review_required disambiguation on shared accounts & inline overrides", async () => {
    let fxProviderCalls = 0;
    const failingFxProvider: PriceProvider = {
      spot: async () => {
        fxProviderCalls += 1;
        throw new Error("FX_UNAVAILABLE");
      },
      history: async () => {
        fxProviderCalls += 1;
        throw new Error("FX_UNAVAILABLE");
      },
    };

    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
      fxOptions: {
        nbpProvider: failingFxProvider,
        ecbProvider: failingFxProvider,
        liveProvider: failingFxProvider,
      },
    });

    try {
      const user = await signUpUser(app, "review-fixes");
      const restoreTarget = await signUpUser(app, "review-restore-dst");
      await enableModules(app, user, ["inbox", "household"]);

      const privPlnAccId = await createAccount(app, user, {
        name: "Race PLN Account",
        visibility: "private",
        currency: "PLN",
        openingBalanceMinor: "10000",
      });
      const sharedPlnAccId = await createAccount(app, user, {
        name: "Shared PLN Account",
        visibility: "shared",
        currency: "PLN",
        openingBalanceMinor: "20000",
      });
      const privEurAccId = await createAccount(app, user, {
        name: "Foreign EUR Account",
        visibility: "private",
        currency: "EUR",
        openingBalanceMinor: "10000",
      });

      await putAlias(app, user, "race-pln", privPlnAccId);
      await putAlias(app, user, "eur-card", privEurAccId);
      const inboxToken = await createInboxToken(
        app,
        user,
        "android_notification",
      );

      // -----------------------------------------------------------------------
      // Finding 1: Account reconcile advisory lock serialization prevents duplicate
      // posting when reconcile() commits a matching bank tx concurrently.
      // -----------------------------------------------------------------------
      await sendWebhook(app, inboxToken, {
        amountMinor: "-2500",
        currency: "PLN",
        occurredAt: "2026-12-18T10:00:00.000Z",
        merchant: "Empik",
        accountAlias: "race-pln",
        source: "android_notification",
        externalEventId: "evt-race-reconcile-1",
      });

      const raceList = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox",
          headers: { cookie: user.jar.header() },
        })
      ).json() as { events: Array<{ id: string; revision: string }> };
      const raceEvt = raceList.events[0]!;

      let signalLockHeld!: () => void;
      const lockHeldPromise = new Promise<void>((resolve) => {
        signalLockHeld = resolve;
      });
      let reconcileCommittedAt = 0;
      let acceptFinishedAt = 0;

      const reconcileTxPromise = withScope(
        user.ctx,
        async (tx) => {
          // Exact same advisory xact lock acquired by packages/core/src/reconcile.ts
          await tx.client.query(
            `SELECT pg_catalog.pg_advisory_xact_lock(
               pg_catalog.hashtextextended('tresorium:reconcile:' || $1::text, 0)
             )`,
            [privPlnAccId.toLowerCase()],
          );
          signalLockHeld();
          await new Promise((r) => setTimeout(r, 150));
          const bankTxId = await post(
            tx,
            privPlnAccId,
            {
              booked: "2026-12-18",
              occurred: "2026-12-18",
              amount: { minor: -2500n, currency: "PLN" },
              payee: "Empik S.A.",
              title: "Ksiazki",
              sourceId: "bank-empik-race-1",
            },
            IDENTITY_PLN_FX,
            { source: "bank_sync" },
          );
          reconcileCommittedAt = Date.now();
          return bankTxId;
        },
        { pool: appPool },
      );

      await lockHeldPromise;
      const concurrentAcceptPromise = withScope(
        user.ctx,
        async (tx) => {
          const res = await acceptInbox(
            tx,
            user.ctx,
            raceEvt.id,
            privPlnAccId,
            BigInt(raceEvt.revision),
            IDENTITY_PLN_FX,
          );
          acceptFinishedAt = Date.now();
          return res;
        },
        { pool: appPool },
      );

      const [raceBankTxId, concurrentAccept] = await Promise.all([
        reconcileTxPromise,
        concurrentAcceptPromise,
      ]);
      expect(acceptFinishedAt).toBeGreaterThanOrEqual(reconcileCommittedAt);
      expect(concurrentAccept).toEqual({
        state: "matched",
        transactionId: raceBankTxId,
      });

      const raceSummary = await withScope(
        user.ctx,
        async (tx) => {
          const bal = await balance(tx, privPlnAccId, "2026-12-31");
          const cnt = await tx.client.query<{ c: string }>(
            "SELECT COUNT(*)::text AS c FROM public.transactions WHERE account_id = $1::uuid",
            [privPlnAccId],
          );
          return { minor: bal.minor, txCount: Number(cnt.rows[0]!.c) };
        },
        { pool: appPool },
      );
      expect(raceSummary).toEqual({ minor: 7500n, txCount: 1 });

      // -----------------------------------------------------------------------
      // Finding 2: Prepared FX quote validation inside write tx + skip external FX
      // when linking existing tx, re-accepting already booked, mismatch, or terminal.
      // -----------------------------------------------------------------------
      const eurFxQuote = {
        instrument: "EUR/PLN",
        currency: "PLN" as const,
        value: { n: 425n, d: 100n },
        at: "2026-12-18T12:00:00.000Z",
        source: "nbp" as const,
        basis: "fixing" as const,
        effectiveDay: "2026-12-18",
        tableNumber: "245/A/NBP/2026",
      };
      const existingEurBankTxId = await withScope(
        user.ctx,
        (tx) =>
          post(
            tx,
            privEurAccId,
            {
              booked: "2026-12-18",
              occurred: "2026-12-18",
              amount: { minor: -1500n, currency: "EUR" },
              payee: "Amazon EU",
              title: "Order 99",
              sourceId: "bank-eur-99",
            },
            eurFxQuote,
            { source: "bank_sync" },
          ),
        { pool: appPool },
      );

      await sendWebhook(app, inboxToken, {
        amountMinor: "-1500",
        currency: "EUR",
        occurredAt: "2026-12-18T14:00:00.000Z",
        merchant: "Amazon EU",
        accountAlias: "eur-card",
        source: "android_notification",
        externalEventId: "evt-eur-link-1",
      });
      await sendWebhook(app, inboxToken, {
        amountMinor: "-2200",
        currency: "EUR",
        occurredAt: "2026-12-18T15:00:00.000Z",
        merchant: "Foreign Stale FX",
        accountAlias: "eur-card",
        source: "android_notification",
        externalEventId: "evt-eur-stale-fx-1",
      });

      const eurEvents = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox",
          headers: { cookie: user.jar.header() },
        })
      ).json() as {
        events: Array<{
          id: string;
          revision: string;
          externalEventId: string;
        }>;
      };
      const eurLinkEvt = eurEvents.events.find(
        (e) => e.externalEventId === "evt-eur-link-1",
      )!;
      const eurStaleEvt = eurEvents.events.find(
        (e) => e.externalEventId === "evt-eur-stale-fx-1",
      )!;

      // 2a. Stale preparedFx (wrong bookedOn, wrong fromCurrency, or null for foreign currency) -> 409 CURRENCY_CHANGED_CONCURRENTLY
      await expect(
        withScope(
          user.ctx,
          (tx) =>
            acceptInboxDetailed(
              tx,
              user.ctx,
              eurStaleEvt.id,
              privEurAccId,
              BigInt(eurStaleEvt.revision),
              eurFxQuote,
              {
                preparedFx: {
                  quote: eurFxQuote,
                  fromCurrency: "EUR",
                  toCurrency: "PLN",
                  bookedOn: "2026-12-10",
                },
              },
            ),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ code: "CURRENCY_CHANGED_CONCURRENTLY" });

      await expect(
        withScope(
          user.ctx,
          (tx) =>
            acceptInboxDetailed(
              tx,
              user.ctx,
              eurStaleEvt.id,
              privEurAccId,
              BigInt(eurStaleEvt.revision),
              eurFxQuote,
              {
                preparedFx: {
                  quote: eurFxQuote,
                  fromCurrency: "USD",
                  toCurrency: "PLN",
                  bookedOn: "2026-12-18",
                },
              },
            ),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ code: "CURRENCY_CHANGED_CONCURRENTLY" });

      await expect(
        withScope(
          user.ctx,
          (tx) =>
            acceptInboxDetailed(
              tx,
              user.ctx,
              eurStaleEvt.id,
              privEurAccId,
              BigInt(eurStaleEvt.revision),
              eurFxQuote,
              { preparedFx: null },
            ),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ code: "CURRENCY_CHANGED_CONCURRENTLY" });

      // 2b. HTTP accept linking existing EUR tx skips external FX completely (0 provider calls, 0 market_gaps)
      const linkEurRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${eurLinkEvt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: eurLinkEvt.revision,
          accountId: privEurAccId,
          linkExistingTransactionId: existingEurBankTxId,
        },
      });
      expect(linkEurRes.statusCode).toBe(200);
      expect(linkEurRes.json()).toMatchObject({
        state: "matched",
        transactionId: existingEurBankTxId,
        ambiguousMatches: [],
      });
      expect(fxProviderCalls).toBe(0);

      // 2c. Re-accepting ALREADY-matched EUR event with a FRESH Idempotency-Key (no linkExistingTransactionId) skips external FX
      const replayEurRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${eurLinkEvt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: eurLinkEvt.revision,
          accountId: privEurAccId,
        },
      });
      expect(replayEurRes.statusCode).toBe(200);
      expect(replayEurRes.json()).toMatchObject({
        state: "matched",
        transactionId: existingEurBankTxId,
        alreadyAccepted: true,
      });
      expect(fxProviderCalls).toBe(0);

      // 2d. Currency mismatch (EUR event onto PLN account) & rejected EUR event skip external FX
      const mismatchRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${eurStaleEvt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: eurStaleEvt.revision,
          accountId: privPlnAccId,
        },
      });
      expect(mismatchRes.statusCode).toBe(422);
      expect(fxProviderCalls).toBe(0);

      const rejEurRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${eurStaleEvt.id}/reject`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { revision: eurStaleEvt.revision },
      });
      expect(rejEurRes.statusCode).toBe(200);

      const acceptRejEurRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${eurStaleEvt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: String(BigInt(eurStaleEvt.revision) + 1n),
          accountId: privEurAccId,
        },
      });
      expect(acceptRejEurRes.statusCode).toBe(409);
      expect(fxProviderCalls).toBe(0);

      const gapCount = await withScope(
        user.ctx,
        async (tx) => {
          const r = await tx.client.query<{ c: string }>(
            "SELECT COUNT(*)::text AS c FROM public.market_gaps",
          );
          return Number(r.rows[0]!.c);
        },
        { pool: appPool },
      );
      expect(gapCount).toBe(0);

      // -----------------------------------------------------------------------
      // Finding 3: Direct POST /api/v1/transactions/:id/void MUST reject transactions
      // referenced by inbox_bookings (even when inbox module is disabled), AND
      // restore validation rejects archives where inbox_bookings links a voided tx.
      // -----------------------------------------------------------------------
      const txListRes = await app.inject({
        method: "GET",
        url: `/api/v1/transactions?accountId=${privPlnAccId}`,
        headers: { cookie: user.jar.header() },
      });
      expect(txListRes.statusCode).toBe(200);
      const txRevision = (
        txListRes.json() as {
          transactions: Array<{ id: string; revision: string }>;
        }
      ).transactions.find((t) => t.id === raceBankTxId)!.revision;

      const voidWhileEnabledRes = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${raceBankTxId}/void`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { revision: txRevision },
      });
      expect(voidWhileEnabledRes.statusCode).toBe(409);
      expect((voidWhileEnabledRes.json() as { code: string }).code).toBe(
        "LINKED_INBOX_BOOKING",
      );

      // Disable inbox module -> direct void guard MUST still reject with 409 LINKED_INBOX_BOOKING
      await enableModules(app, user, ["household"]);
      const voidWhileDisabledRes = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${raceBankTxId}/void`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { revision: txRevision },
      });
      expect(voidWhileDisabledRes.statusCode).toBe(409);
      expect((voidWhileDisabledRes.json() as { code: string }).code).toBe(
        "LINKED_INBOX_BOOKING",
      );

      // Re-enable inbox and verify archive restore rejects tampered voided inbox_bookings tx
      await enableModules(app, user, ["inbox", "household"]);
      const cleanZip = await collectZipBytes(
        exportAll(user.ctx, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
        }),
      );
      const reader = new ZipReader(new Uint8ArrayReader(cleanZip));
      const zipEntries = await reader.getEntries();
      const zipFiles = new Map<string, Uint8Array>();
      for (const entry of zipEntries) {
        if (entry.directory || !entry.getData) continue;
        const writer = new Uint8ArrayWriter();
        await entry.getData(writer);
        zipFiles.set(entry.filename, await writer.getData());
      }
      await reader.close();

      const txRows = JSON.parse(
        Buffer.from(zipFiles.get("transactions.json")!).toString("utf8"),
      ) as Array<Record<string, unknown>>;
      for (const r of txRows) {
        if (String(r.id).toLowerCase() === raceBankTxId.toLowerCase()) {
          r.status = "voided";
          r.voided_at = "2026-12-19T00:00:00.000Z";
        }
      }
      const nextTxBytes = new Uint8Array(
        Buffer.from(JSON.stringify(txRows, null, 2), "utf8"),
      );
      zipFiles.set("transactions.json", nextTxBytes);
      const manifest = JSON.parse(
        Buffer.from(zipFiles.get("manifest.json")!).toString("utf8"),
      ) as {
        files: Array<{ path: string; sha256: string; bytes: number }>;
      };
      const txManifestEntry = manifest.files.find(
        (f) => f.path === "transactions.json",
      );
      if (txManifestEntry) {
        txManifestEntry.sha256 = crypto
          .createHash("sha256")
          .update(nextTxBytes)
          .digest("hex");
        txManifestEntry.bytes = nextTxBytes.byteLength;
      }
      zipFiles.set(
        "manifest.json",
        new Uint8Array(Buffer.from(JSON.stringify(manifest, null, 2), "utf8")),
      );

      const outWriter = new Uint8ArrayWriter();
      const zipWriter = new ZipWriter(outWriter, { bufferedWrite: true });
      for (const [name, data] of zipFiles.entries()) {
        await zipWriter.add(name, new Uint8ArrayReader(data));
      }
      await zipWriter.close();
      const tamperedZip = await outWriter.getData();

      await expect(
        planRestore(restoreTarget.ctx, tamperedZip, {
          pool: appPool,
        }),
      ).rejects.toMatchObject({
        code: "ARCHIVE_VOIDED_LINKED_TRANSACTION",
        details: { table: "inbox_bookings" },
      });

      // -----------------------------------------------------------------------
      // Finding 4: Ambiguous shared-account accept & inline-overridden accept return
      // ambiguousMatches, reload surfaces shared candidates, and forcePostNew resolves cleanly.
      // -----------------------------------------------------------------------
      const sharedBankTx1 = await withScope(
        user.ctx,
        (tx) =>
          post(
            tx,
            sharedPlnAccId,
            {
              booked: "2026-12-19",
              occurred: "2026-12-19",
              amount: { minor: -1999n, currency: "PLN" },
              payee: "Rossmann",
              title: "Zakupy 1",
              sourceId: "shared-rossmann-1",
            },
            IDENTITY_PLN_FX,
            { source: "bank_sync" },
          ),
        { pool: appPool },
      );
      const sharedBankTx2 = await withScope(
        user.ctx,
        (tx) =>
          post(
            tx,
            sharedPlnAccId,
            {
              booked: "2026-12-19",
              occurred: "2026-12-19",
              amount: { minor: -1999n, currency: "PLN" },
              payee: "Rossmann",
              title: "Zakupy 2",
              sourceId: "shared-rossmann-2",
            },
            IDENTITY_PLN_FX,
            { source: "bank_sync" },
          ),
        { pool: appPool },
      );

      await sendWebhook(app, inboxToken, {
        amountMinor: "-1999",
        currency: "PLN",
        occurredAt: "2026-12-19T09:00:00.000Z",
        merchant: "Rossmann",
        accountAlias: "race-pln",
        source: "android_notification",
        externalEventId: "evt-shared-ambig-1",
      });
      await sendWebhook(app, inboxToken, {
        amountMinor: "-1111",
        currency: "PLN",
        occurredAt: "2026-12-19T10:00:00.000Z",
        merchant: "Original Placeholder",
        accountAlias: "race-pln",
        source: "android_notification",
        externalEventId: "evt-inline-override-ambig-2",
      });

      const pendingForShared = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox?state=pending",
          headers: { cookie: user.jar.header() },
        })
      ).json() as {
        events: Array<{
          id: string;
          revision: string;
          externalEventId: string;
        }>;
      };
      const sharedAmbigEvt = pendingForShared.events.find(
        (e) => e.externalEventId === "evt-shared-ambig-1",
      )!;
      const inlineAmbigEvt = pendingForShared.events.find(
        (e) => e.externalEventId === "evt-inline-override-ambig-2",
      )!;

      // 4a. Shared-account ambiguous accept returns ambiguousMatches directly AND GET reload surfaces them
      const sharedAmbigAcceptRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${sharedAmbigEvt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: sharedAmbigEvt.revision,
          accountId: sharedPlnAccId,
        },
      });
      expect(sharedAmbigAcceptRes.statusCode).toBe(200);
      const sharedAmbigAcceptBody = sharedAmbigAcceptRes.json() as {
        state: string;
        transactionId: string | null;
        ambiguousMatches: Array<{ transactionId: string; accountId: string }>;
        event: { revision: string };
      };
      expect(sharedAmbigAcceptBody.state).toBe("review_required");
      expect(sharedAmbigAcceptBody.transactionId).toBeNull();
      expect(sharedAmbigAcceptBody.ambiguousMatches).toHaveLength(2);
      expect(
        sharedAmbigAcceptBody.ambiguousMatches.map((m) => m.transactionId),
      ).toEqual(expect.arrayContaining([sharedBankTx1, sharedBankTx2]));
      expect(
        sharedAmbigAcceptBody.ambiguousMatches.every(
          (m) => m.accountId === sharedPlnAccId,
        ),
      ).toBe(true);

      // Reload GET /api/v1/inbox?state=review_required -> shared candidates survive reload!
      const reloadSharedReview = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox?state=review_required",
          headers: { cookie: user.jar.header() },
        })
      ).json() as {
        events: Array<{
          id: string;
          existingMatches: Array<{ transactionId: string; accountId: string }>;
        }>;
      };
      const reloadedSharedEvt = reloadSharedReview.events.find(
        (e) => e.id === sharedAmbigEvt.id,
      )!;
      expect(reloadedSharedEvt.existingMatches).toHaveLength(2);
      expect(
        reloadedSharedEvt.existingMatches.map((m) => m.transactionId),
      ).toEqual(expect.arrayContaining([sharedBankTx1, sharedBankTx2]));

      // 4b. Inline-overridden accept (without PATCH first) returns ambiguousMatches, has empty persisted existingMatches on reload, and resolves cleanly via forcePostNew
      const inlineAmbigAcceptRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${inlineAmbigEvt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: inlineAmbigEvt.revision,
          accountId: sharedPlnAccId,
          amountMinor: "-1999",
          merchant: "Rossmann",
        },
      });
      expect(inlineAmbigAcceptRes.statusCode).toBe(200);
      const inlineAmbigBody = inlineAmbigAcceptRes.json() as {
        state: string;
        transactionId: string | null;
        ambiguousMatches: Array<{ transactionId: string; accountId: string }>;
        event: { revision: string };
      };
      expect(inlineAmbigBody.state).toBe("review_required");
      expect(inlineAmbigBody.transactionId).toBeNull();
      expect(inlineAmbigBody.ambiguousMatches).toHaveLength(2);

      // After reload, persisted fields (-1111, Original Placeholder) have 0 matches, yet forcePostNew resolves cleanly!
      const reloadInlineReview = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox?state=review_required",
          headers: { cookie: user.jar.header() },
        })
      ).json() as {
        events: Array<{
          id: string;
          revision: string;
          existingMatches: Array<{ transactionId: string }>;
        }>;
      };
      const reloadedInlineEvt = reloadInlineReview.events.find(
        (e) => e.id === inlineAmbigEvt.id,
      )!;
      expect(reloadedInlineEvt.existingMatches).toHaveLength(0);

      const forcePostRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${inlineAmbigEvt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: reloadedInlineEvt.revision,
          accountId: sharedPlnAccId,
          forcePostNew: true,
        },
      });
      expect(forcePostRes.statusCode).toBe(200);
      expect(forcePostRes.json()).toMatchObject({
        state: "accepted",
        ambiguousMatches: [],
      });

      // Link the shared ambiguous event to sharedBankTx1 cleanly
      const linkSharedRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${sharedAmbigEvt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: sharedAmbigAcceptBody.event.revision,
          accountId: sharedPlnAccId,
          linkExistingTransactionId: sharedBankTx1,
        },
      });
      expect(linkSharedRes.statusCode).toBe(200);
      expect(linkSharedRes.json()).toMatchObject({
        state: "matched",
        transactionId: sharedBankTx1,
      });

      // Verify Inbox.tsx exposes forcePostNew even when existingMatches is empty & consumes ambiguousMatches
      const repoRoot = path.resolve(import.meta.dirname, "../..");
      const inboxUiSource = await fs.readFile(
        path.join(repoRoot, "apps/web/src/features/Inbox.tsx"),
        "utf8",
      );
      expect(inboxUiSource).toContain("isReviewRequiredUnbooked");
      expect(inboxUiSource).toContain("result.ambiguousMatches");
      expect(inboxUiSource).toContain("accountIdOverride: match.accountId");
      expect(inboxUiSource).toContain("reviewRequiredNoCandidatesTitle");
      expect(() => assertM3v2Namespaces()).not.toThrow();

      // [Direct /inbox route guard] Verify main.tsx gates <Inbox on inboxEnabled BEFORE <Suspense>
      // so visiting /inbox directly while disabled never loads the lazy Inbox chunk or locale!
      const mainSrc = await fs.readFile(
        path.join(repoRoot, "apps/web/src/main.tsx"),
        "utf8",
      );
      const inboxBranchIdx = mainSrc.indexOf('activeView === "inbox"');
      expect(inboxBranchIdx).toBeGreaterThan(-1);
      const inboxBranchSlice = mainSrc.slice(inboxBranchIdx, inboxBranchIdx + 900);
      expect(inboxBranchSlice).toContain("!inboxEnabled ?");
      expect(inboxBranchSlice.indexOf("!inboxEnabled ?")).toBeLessThan(
        inboxBranchSlice.indexOf("<Inbox"),
      );
    } finally {
      await app.close();
    }
  });

  it("[Block 1 I4] schedules periodic inbox.expire in job_schedules on enable, excludes overdue pending items from GET /api/v1/inbox counts before worker tick, and disables schedule on module disable", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });
    try {
      const user = await signUpUser(app, "inbox-expire-sched");

      // 1. Enable inbox via PUT /api/v1/modules -> registers enabled inbox.expire schedule
      await enableModules(app, user, ["inbox"]);
      const afterEnable = await withScope(
        user.ctx,
        async (tx) => {
          const r = await tx.client.query<{
            kind: string;
            schedule_key: string;
            interval_seconds: number;
            enabled: boolean;
            module_key: string | null;
          }>(
            `SELECT kind, schedule_key, interval_seconds, enabled, module_key
             FROM public.job_schedules
             WHERE kind = 'inbox.expire'`,
          );
          return r.rows;
        },
        { pool: appPool },
      );
      expect(afterEnable).toHaveLength(1);
      expect(afterEnable[0]).toMatchObject({
        kind: "inbox.expire",
        schedule_key: "inbox_expire_1h",
        interval_seconds: 3600,
        enabled: true,
        module_key: "inbox",
      });

      // 2. Seed 1 active pending event and 1 overdue pending event (expires_at <= now())
      const accId = await createAccount(app, user, {
        name: "Sched Card",
        visibility: "private",
        openingBalanceMinor: "10000",
        currency: "PLN",
      });
      await putAlias(app, user, "sched-card", accId);
      const token = await createInboxToken(app, user, "android_notification");
      await sendWebhook(app, token, {
        amountMinor: "-1000",
        currency: "PLN",
        occurredAt: "2026-12-15T10:00:00Z",
        merchant: "Active Coffee",
        accountAlias: "sched-card",
        source: "android_notification",
        externalEventId: "evt-sched-active",
      });
      await sendWebhook(app, token, {
        amountMinor: "-2000",
        currency: "PLN",
        occurredAt: "2026-12-15T11:00:00Z",
        merchant: "Overdue Coffee",
        accountAlias: "sched-card",
        source: "android_notification",
        externalEventId: "evt-sched-overdue",
      });

      await withScope(
        user.ctx,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.inbox_events
             SET expires_at = created_at + interval '1 millisecond'
             WHERE external_event_id = 'evt-sched-overdue'`,
          );
        },
        { pool: appPool },
      );
      await new Promise((r) => setTimeout(r, 25));

      // Before worker tick runs, GET /api/v1/inbox MUST exclude overdue row from pendingCount & ?state=pending!
      const pendingListRes = await app.inject({
        method: "GET",
        url: "/api/v1/inbox?state=pending",
        headers: { cookie: user.jar.header() },
      });
      expect(pendingListRes.statusCode).toBe(200);
      const pendingBody = pendingListRes.json() as {
        pendingCount: number;
        events: Array<{ externalEventId: string; state: string }>;
      };
      expect(pendingBody.pendingCount).toBe(1);
      expect(pendingBody.events.map((e) => e.externalEventId)).toEqual([
        "evt-sched-active",
      ]);

      // Overdue row appears under ?state=expired with state='expired' even before worker tick
      const expiredListRes = await app.inject({
        method: "GET",
        url: "/api/v1/inbox?state=expired",
        headers: { cookie: user.jar.header() },
      });
      expect(expiredListRes.statusCode).toBe(200);
      const expiredBody = expiredListRes.json() as {
        events: Array<{ externalEventId: string; state: string }>;
      };
      expect(expiredBody.events).toEqual([
        expect.objectContaining({
          externalEventId: "evt-sched-overdue",
          state: "expired",
        }),
      ]);

      // 3. Disable inbox via PUT /api/v1/modules -> stops/disables inbox.expire schedule!
      await enableModules(app, user, []);
      const afterDisable = await withScope(
        user.ctx,
        async (tx) => {
          const r = await tx.client.query<{ enabled: boolean }>(
            `SELECT enabled
             FROM public.job_schedules
             WHERE kind = 'inbox.expire'`,
          );
          return r.rows;
        },
        { pool: appPool },
      );
      expect(afterDisable).toEqual([{ enabled: false }]);
    } finally {
      await app.close();
    }
  });
});
