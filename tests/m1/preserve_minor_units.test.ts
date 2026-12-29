import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  ACCOUNT_KINDS,
  assertPgBigInt,
  balance,
  currencyScale,
  formatMinorDecimal,
  MoneyOverflowError,
  minor,
  PG_BIGINT_MAX,
  PG_BIGINT_MIN,
  roundRatio,
  SUPPORTED_CURRENCIES,
  scaleMoney,
} from "../../packages/core/src/money.js";
import { NotFoundError, ValidationError } from "../../packages/core/src/types.js";
import {
  getDefaultMigrationsDir,
  getExpectedMigrationVersions,
  loadMigrationFiles,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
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
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

describe("M1-09 · Exact minor-unit arithmetic & ISO-4217 currency scales", () => {
  it("preserves exact minor units above Number.MAX_SAFE_INTEGER and enforces currency scales via Intl", () => {
    expect(minor("90071992547409.93", "PLN")).toBe(9007199254740993n);
    expect(minor("1.234", "KWD")).toBe(1234n);
    expect(minor("-0.05", "PLN")).toBe(-5n);
    expect(minor("+42.5", "PLN")).toBe(4250n);
    expect(minor("10", "EUR")).toBe(1000n);
    expect(minor("0", "PLN")).toBe(0n);
    expect(minor("-0.00", "PLN")).toBe(0n);
    expect(minor("1500", "JPY")).toBe(1500n);
    expect(minor("-999", "KRW")).toBe(-999n);
    expect(minor("0.005", "BHD")).toBe(5n);
    expect(minor("12.340", "OMR")).toBe(12340n);

    expect(currencyScale("PLN")).toBe(2);
    expect(currencyScale("JPY")).toBe(0);
    expect(currencyScale("KRW")).toBe(0);
    expect(currencyScale("KWD")).toBe(3);
    expect(currencyScale("BHD")).toBe(3);
    expect(currencyScale("OMR")).toBe(3);
    expect(SUPPORTED_CURRENCIES).toContain("PLN");
    expect(SUPPORTED_CURRENCIES).toContain("JPY");
    expect(SUPPORTED_CURRENCIES).toContain("KWD");

    expect(formatMinorDecimal(9007199254740993n, "PLN")).toBe(
      "90071992547409.93",
    );
    expect(formatMinorDecimal(-5n, "PLN")).toBe("-0.05");
    expect(formatMinorDecimal(1234n, "KWD")).toBe("1.234");
    expect(formatMinorDecimal(1500n, "JPY")).toBe("1500");

    // Excess fractional digits rejected instead of truncated
    expect(() => minor("1.1", "JPY")).toThrow(ValidationError);
    expect(() => minor("1.0", "JPY")).toThrow(ValidationError);
    expect(() => minor("1.234", "PLN")).toThrow(ValidationError);
    expect(() => minor("1.2345", "KWD")).toThrow(ValidationError);

    // Malformed strings & unsupported currencies rejected
    expect(() => minor("", "PLN")).toThrow(ValidationError);
    expect(() => minor("   ", "PLN")).toThrow(ValidationError);
    expect(() => minor("1 000.00", "PLN")).toThrow(ValidationError);
    expect(() => minor("1e5", "PLN")).toThrow(ValidationError);
    expect(() => minor("1,23", "PLN")).toThrow(ValidationError);
    expect(() => minor(".50", "PLN")).toThrow(ValidationError);
    expect(() => minor("10.", "PLN")).toThrow(ValidationError);
    expect(() => minor("10.00", "ZZZ")).toThrow(ValidationError);
    expect(() => minor("10.00", "XXX")).toThrow(ValidationError);
    expect(() => minor("10.00", "BTC")).toThrow(ValidationError);
    expect(() => currencyScale("ZZZ")).toThrow(ValidationError);
  });

  it("rejects PG signed 64-bit bigint overflow explicitly with MONEY_OVERFLOW", () => {
    expect(PG_BIGINT_MAX).toBe(9223372036854775807n);
    expect(PG_BIGINT_MIN).toBe(-9223372036854775808n);

    expect(assertPgBigInt(PG_BIGINT_MAX)).toBe(PG_BIGINT_MAX);
    expect(assertPgBigInt(PG_BIGINT_MIN)).toBe(PG_BIGINT_MIN);
    expect(minor("92233720368547758.07", "PLN")).toBe(PG_BIGINT_MAX);
    expect(minor("-92233720368547758.08", "PLN")).toBe(PG_BIGINT_MIN);

    expect(() => assertPgBigInt(PG_BIGINT_MAX + 1n)).toThrow(RangeError);
    expect(() => assertPgBigInt(PG_BIGINT_MAX + 1n)).toThrow(/MONEY_OVERFLOW/);
    expect(() => assertPgBigInt(PG_BIGINT_MIN - 1n)).toThrow(/MONEY_OVERFLOW/);
    expect(() => minor("92233720368547758.08", "PLN")).toThrow(
      MoneyOverflowError,
    );
    expect(() => minor("92233720368547758.08", "PLN")).toThrow(/MONEY_OVERFLOW/);
    expect(() => minor("-92233720368547758.09", "PLN")).toThrow(/MONEY_OVERFLOW/);

    // 200,000-digit string rejected cleanly and fast in O(n) without calling BigInt()
    const giant = "9".repeat(200_000);
    const start = performance.now();
    expect(() => minor(giant, "PLN")).toThrow(MoneyOverflowError);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("rounds halves away from zero in roundRatio and multiplies before dividing in scaleMoney", () => {
    expect(roundRatio(5n, 2n)).toBe(3n);
    expect(roundRatio(-5n, 2n)).toBe(-3n);
    expect(roundRatio(4n, 2n)).toBe(2n);
    expect(roundRatio(-4n, 2n)).toBe(-2n);
    expect(roundRatio(1n, 2n)).toBe(1n);
    expect(roundRatio(-1n, 2n)).toBe(-1n);
    expect(roundRatio(1n, 3n)).toBe(0n);
    expect(roundRatio(-1n, 3n)).toBe(0n);
    expect(roundRatio(2n, 3n)).toBe(1n);
    expect(roundRatio(-2n, 3n)).toBe(-1n);
    expect(roundRatio(0n, 7n)).toBe(0n);

    expect(() => roundRatio(1n, 0n)).toThrow(RangeError);
    expect(() => roundRatio(1n, -2n)).toThrow(RangeError);
    expect(() => roundRatio(PG_BIGINT_MAX + 1n, 1n)).toThrow(/MONEY_OVERFLOW/);

    // Multiply before dividing: 5 * (3/2) = 15/2 = 7.5 -> 8n (not (5/2)*3 = 6n or 9n)
    expect(scaleMoney(5n, { n: 3n, d: 2n })).toBe(8n);
    expect(scaleMoney(-5n, { n: 3n, d: 2n })).toBe(-8n);
    expect(scaleMoney(100n, { n: 1n, d: 3n })).toBe(33n);
    expect(scaleMoney(200n, { n: 1n, d: 3n })).toBe(67n);
    expect(scaleMoney(1000n, { n: 3n, d: 2n })).toBe(1500n);
    // Intermediate > PG_BIGINT_MAX succeeds when final scaled output fits PG bigint
    expect(scaleMoney(PG_BIGINT_MAX, { n: 2n, d: 2n })).toBe(PG_BIGINT_MAX);

    expect(() => scaleMoney(100n, { n: 1n, d: 0n })).toThrow(RangeError);
    expect(() => scaleMoney(PG_BIGINT_MAX, { n: 2n, d: 1n })).toThrow(
      /MONEY_OVERFLOW/,
    );
  });
});

describe("M1-09 · Ledger migration 007, balance(tx, account, day), and /api/v1/accounts API", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  const origin = "http://localhost:3109";

  async function signUpSession(name: string): Promise<{
    userId: string;
    workspaceId: string;
    cookie: string;
    csrfToken: string;
  }> {
    const email = `acct-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `AcctPass!-${crypto.randomBytes(6).toString("hex")}`;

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
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const body = signUpRes.json() as { user: { id: string } };

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const { csrfToken } = csrfRes.json() as { csrfToken: string };
    const cookie = toCookieHeader(jar);

    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie },
    });
    expect(prefsRes.statusCode).toBe(200);
    const workspaceId = (prefsRes.json() as { workspaceId: string }).workspaceId;

    return {
      userId: body.user.id,
      workspaceId,
      cookie,
      csrfToken,
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(7);

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool: db.createPool(authUrl),
        bootstrapDb: db.createPool(bootstrapUrl),
        auditDb: db.createPool(auditUrl),
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  });

  it("supports CRUD across all 6 account kinds, parent/subaccount hierarchy, shared/private scopes, and archive/unarchive preserving history", async () => {
    const owner = await signUpSession("Accounts Owner");
    const createdByKind = new Map<string, string>();

    // Create checking parent first, then remaining 5 kinds (including subaccount linked to checking)
    for (const kind of ACCOUNT_KINDS) {
      const parentAccountId =
        kind === "subaccount" ? createdByKind.get("checking") ?? null : null;
      const currency =
        kind === "payment" ? "EUR" : kind === "cash" ? "JPY" : "PLN";
      const openingBalanceMinor =
        kind === "checking"
          ? "150000"
          : kind === "cash"
            ? "5000"
            : kind === "subaccount"
              ? "25000"
              : "0";
      const visibility = kind === "savings" ? "private" : "shared";

      const res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": `create-kind-${kind}`,
          "content-type": "application/json",
        },
        payload: {
          name: `My ${kind} account`,
          kind,
          currency,
          visibility,
          parentAccountId,
          openingBalanceMinor,
          openingBalanceOn: "2026-01-10",
        },
      });
      expect(res.statusCode, `POST kind=${kind}`).toBe(201);
      const body = res.json() as {
        account: {
          id: string;
          kind: string;
          currency: string;
          visibility: string;
          parentAccountId: string | null;
          openingBalanceMinor: string;
          openingBalanceOn: string;
          balanceMinor: string;
          archivedAt: string | null;
          revision: string;
        };
      };
      expect(body.account.kind).toBe(kind);
      expect(body.account.currency).toBe(currency);
      expect(body.account.visibility).toBe(visibility);
      expect(body.account.parentAccountId).toBe(parentAccountId);
      expect(body.account.openingBalanceMinor).toBe(openingBalanceMinor);
      expect(body.account.openingBalanceOn).toBe("2026-01-10");
      expect(body.account.archivedAt).toBeNull();
      expect(body.account.revision).toBe("1");
      createdByKind.set(kind, body.account.id);
    }

    // List all 6 accounts
    const listRes = await app.inject({
      method: "GET",
      url: "/api/v1/accounts?day=2026-01-15",
      headers: { cookie: owner.cookie },
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json() as {
      workspaceKind: string;
      day: string;
      accounts: Array<{ id: string; balanceMinor: string }>;
    };
    expect(listBody.workspaceKind).toBe("personal");
    expect(listBody.day).toBe("2026-01-15");
    expect(listBody.accounts).toHaveLength(6);

    const checkingId = createdByKind.get("checking")!;
    const subId = createdByKind.get("subaccount")!;

    // Update account name & opening balance with optimistic revision=1 -> revision=2
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${checkingId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "patch-checking-1",
        "content-type": "application/json",
      },
      payload: {
        revision: "1",
        name: "Primary ROR",
        openingBalanceMinor: "200000",
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().account.name).toBe("Primary ROR");
    expect(patchRes.json().account.openingBalanceMinor).toBe("200000");
    expect(patchRes.json().account.revision).toBe("2");

    // Stale revision=1 -> 409 REVISION_CONFLICT
    const stalePatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${checkingId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "patch-checking-stale",
        "content-type": "application/json",
      },
      payload: {
        revision: "1",
        name: "Should Conflict",
      },
    });
    expect(stalePatch.statusCode).toBe(409);

    // Cycle detection: checking cannot become child of its own subaccount -> 422
    const cyclePatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${checkingId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "patch-checking-cycle",
        "content-type": "application/json",
      },
      payload: {
        revision: "2",
        parentAccountId: subId,
      },
    });
    expect(cyclePatch.statusCode).toBe(422);

    // Post a transaction on subaccount, then archive subaccount -> history & balance preserved!
    await withScope(
      { workspace_id: owner.workspaceId, user_id: owner.userId, role: "owner" },
      async (tx) => {
        const accRow = await tx.client.query<{
          scope_id: string;
          owner_user_id: string;
          visibility: string;
        }>(
          "SELECT scope_id, owner_user_id, visibility FROM public.accounts WHERE id = $1::uuid",
          [subId],
        );
        const s = accRow.rows[0]!;
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, status
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-01-12', 12500, 'PLN', 'Transfer', 'Top up', 'posted')`,
          [owner.workspaceId, s.scope_id, s.owner_user_id, s.visibility, subId],
        );
      },
      { pool: appPool },
    );

    const archiveRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${subId}/archive`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "archive-sub-1",
      },
    });
    expect(archiveRes.statusCode).toBe(200);
    expect(archiveRes.json().account.archivedAt).not.toBeNull();

    // Default list hides archived, includeArchived=true shows it with preserved balance 25000 + 12500 = 37500
    const activeList = await app.inject({
      method: "GET",
      url: "/api/v1/accounts?day=2026-01-15",
      headers: { cookie: owner.cookie },
    });
    expect(activeList.json().accounts.map((a: { id: string }) => a.id)).not.toContain(
      subId,
    );

    const allList = await app.inject({
      method: "GET",
      url: "/api/v1/accounts?includeArchived=true&day=2026-01-15",
      headers: { cookie: owner.cookie },
    });
    const archivedAcc = allList
      .json()
      .accounts.find((a: { id: string }) => a.id === subId);
    expect(archivedAcc).toBeDefined();
    expect(archivedAcc.archivedAt).not.toBeNull();
    expect(archivedAcc.balanceMinor).toBe("37500");

    // Balance endpoint still computes intact historical balance on archived account
    const archivedBalRes = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${subId}/balance?day=2026-01-15`,
      headers: { cookie: owner.cookie },
    });
    expect(archivedBalRes.statusCode).toBe(200);
    expect(archivedBalRes.json()).toEqual({
      accountId: subId,
      day: "2026-01-15",
      minor: "37500",
      currency: "PLN",
    });

    // Unarchive restores account cleanly
    const unarchiveRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${subId}/unarchive`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "unarchive-sub-1",
      },
    });
    expect(unarchiveRes.statusCode).toBe(200);
    expect(unarchiveRes.json().account.archivedAt).toBeNull();

    // Currency change forbidden once posted transactions exist -> 409
    const currencyChangeRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${subId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "change-currency-posted",
        "content-type": "application/json",
      },
      payload: {
        revision: unarchiveRes.json().account.revision,
        currency: "EUR",
      },
    });
    expect(currencyChangeRes.statusCode).toBe(409);
    expect(currencyChangeRes.json().code).toBe("ACCOUNT_CURRENCY_IMMUTABLE");

    // No DELETE endpoint exists on /api/v1/accounts/:id -> 404
    const deleteRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/accounts/${subId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "delete-attempt",
      },
    });
    expect(deleteRes.statusCode).toBe(404);

    // Archive parent (checking), verify new child under archived parent is rejected (422),
    // while renaming existing child without changing parentAccountId still succeeds!
    const archiveParentRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${checkingId}/archive`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "archive-checking-parent",
      },
    });
    expect(archiveParentRes.statusCode).toBe(200);

    const newChildUnderArchived = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "child-under-archived-parent",
        "content-type": "application/json",
      },
      payload: {
        name: "Invalid Sub",
        kind: "subaccount",
        currency: "PLN",
        visibility: "shared",
        parentAccountId: checkingId,
        openingBalanceOn: "2026-01-15",
      },
    });
    expect(newChildUnderArchived.statusCode).toBe(422);

    const renameChildWithArchivedParent = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${subId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "rename-sub-archived-parent",
        "content-type": "application/json",
      },
      payload: {
        revision: unarchiveRes.json().account.revision,
        name: "Renamed Subaccount",
        parentAccountId: checkingId,
      },
    });
    expect(renameChildWithArchivedParent.statusCode).toBe(200);
    expect(renameChildWithArchivedParent.json().account.name).toBe(
      "Renamed Subaccount",
    );

    // Detach subaccount from parent by setting parentAccountId: null
    const detachChild = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${subId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "detach-sub-parent",
        "content-type": "application/json",
      },
      payload: {
        revision: renameChildWithArchivedParent.json().account.revision,
        parentAccountId: null,
      },
    });
    expect(detachChild.statusCode).toBe(200);
    expect(detachChild.json().account.parentAccountId).toBeNull();
  });

  it("computes balance(tx, accountId, day) accurately before, on, and after opening_balance_on with posted, voided, and >MAX_SAFE_INTEGER bigint amounts", async () => {
    const owner = await signUpSession("Balance Owner");

    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "create-huge-acct",
        "content-type": "application/json",
      },
      payload: {
        name: "Vault Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "9007199254740993",
        openingBalanceOn: "2026-03-10",
      },
    });
    expect(createRes.statusCode).toBe(201);
    const accountId = createRes.json().account.id as string;

    await withScope(
      { workspace_id: owner.workspaceId, user_id: owner.userId, role: "owner" },
      async (tx) => {
        const accRow = await tx.client.query<{
          scope_id: string;
          owner_user_id: string;
          visibility: string;
        }>(
          "SELECT scope_id, owner_user_id, visibility FROM public.accounts WHERE id = $1::uuid",
          [accountId],
        );
        const s = accRow.rows[0]!;

        // 1. Transaction before opening_balance_on (ignored when opening balance starts on 2026-03-10)
        // 2. Posted transaction on opening_balance_on (+1000)
        // 3. Posted transaction after opening_balance_on (-400)
        // 4. Voided transaction after opening_balance_on (-999999, excluded!)
        // 5. Future posted transaction (+5000 on 2026-03-20)
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, status, source, source_id, fingerprint,
             tax_deductible_pct_bps, cost_center
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-03-09', 7777, 'PLN', 'posted', 'manual', 'src-1', 'fp-dup', NULL, NULL),
             ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-03-10', 1000, 'PLN', 'posted', 'manual', 'src-2', 'fp-dup', 10000, 'HQ-OPS'),
             ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-03-15', -400, 'PLN', 'posted', 'manual', 'src-3', 'fp-dup', 5000, 'R&D'),
             ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-03-15', -999999, 'PLN', 'voided', 'manual', 'src-4', NULL, 0, NULL),
             ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-03-20', 5000, 'PLN', 'posted', 'manual', 'src-5', NULL, NULL, NULL)`,
          [
            owner.workspaceId,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            accountId,
          ],
        );

        // Before opening_balance_on -> 0n
        expect(await balance(tx, accountId, "2026-03-09")).toEqual({
          minor: 0n,
          currency: "PLN",
        });
        // On opening_balance_on -> opening + same-day posted
        expect(await balance(tx, accountId, "2026-03-10")).toEqual({
          minor: 9007199254741993n,
          currency: "PLN",
        });
        // After opening_balance_on (2026-03-15) -> 9007199254740993 + 1000 - 400 (voided excluded!)
        expect(await balance(tx, accountId, "2026-03-15")).toEqual({
          minor: 9007199254741593n,
          currency: "PLN",
        });
        // On 2026-03-20 -> includes +5000
        expect(await balance(tx, accountId, "2026-03-20")).toEqual({
          minor: 9007199254746593n,
          currency: "PLN",
        });
      },
      { pool: appPool },
    );

    // Duplicate source_id on same account rejected by partial unique index
    await expect(
      withScope(
        { workspace_id: owner.workspaceId, user_id: owner.userId, role: "owner" },
        async (tx) => {
          const accRow = await tx.client.query<{
            scope_id: string;
            owner_user_id: string;
            visibility: string;
          }>(
            "SELECT scope_id, owner_user_id, visibility FROM public.accounts WHERE id = $1::uuid",
            [accountId],
          );
          const s = accRow.rows[0]!;
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency, source, source_id
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-03-16', 100, 'PLN', 'csv', 'src-2')`,
            [
              owner.workspaceId,
              s.scope_id,
              s.owner_user_id,
              s.visibility,
              accountId,
            ],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    // B2B tax_deductible_pct_bps check constraint enforces 0..10000
    await expect(
      withScope(
        { workspace_id: owner.workspaceId, user_id: owner.userId, role: "owner" },
        async (tx) => {
          const accRow = await tx.client.query<{
            scope_id: string;
            owner_user_id: string;
            visibility: string;
          }>(
            "SELECT scope_id, owner_user_id, visibility FROM public.accounts WHERE id = $1::uuid",
            [accountId],
          );
          const s = accRow.rows[0]!;
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency, tax_deductible_pct_bps
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-03-16', 100, 'PLN', 10001)`,
            [
              owner.workspaceId,
              s.scope_id,
              s.owner_user_id,
              s.visibility,
              accountId,
            ],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // HTTP /balance returns exact decimal string above MAX_SAFE_INTEGER
    const balHttp = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${accountId}/balance?day=2026-03-15`,
      headers: { cookie: owner.cookie },
    });
    expect(balHttp.statusCode).toBe(200);
    expect(balHttp.json()).toEqual({
      accountId,
      day: "2026-03-15",
      minor: "9007199254741593",
      currency: "PLN",
    });
  });

  it("enforces private scope isolation, viewer 403, cross-scope parent rejection, and idempotency replay/conflict", async () => {
    const owner = await signUpSession("Isolation Owner");
    const member = await signUpSession("Isolation Member");
    const viewer = await signUpSession("Isolation Viewer");

    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'member', 'active'),
              ($1::uuid, $3::uuid, 'viewer', 'active')`,
      [owner.workspaceId, member.userId, viewer.userId],
    );

    // Owner creates a shared account (with idempotency replay & conflict checks)
    const createShared = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "shared-acct-idemp",
        "content-type": "application/json",
      },
      payload: {
        name: "Household Shared",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "50000",
        openingBalanceOn: "2026-02-01",
      },
    });
    expect(createShared.statusCode).toBe(201);
    const sharedId = createShared.json().account.id as string;

    const replayShared = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "shared-acct-idemp",
        "content-type": "application/json",
      },
      payload: {
        name: "Household Shared",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "50000",
        openingBalanceOn: "2026-02-01",
      },
    });
    expect(replayShared.statusCode).toBe(201);
    expect(replayShared.headers["idempotency-replayed"]).toBe("true");
    expect(replayShared.json().account.id).toBe(sharedId);

    const conflictShared = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "shared-acct-idemp",
        "content-type": "application/json",
      },
      payload: {
        name: "Different Payload",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "50000",
        openingBalanceOn: "2026-02-01",
      },
    });
    expect(conflictShared.statusCode).toBe(409);
    expect(conflictShared.json().code).toBe("IDEMPOTENCY_CONFLICT");

    // Member creates their OWN private account in Owner's workspace (auto-provisions member's private scope if absent)
    const memberPrivateRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: member.cookie,
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": "member-private-1",
        "content-type": "application/json",
      },
      payload: {
        name: "Member Secret Stash",
        kind: "savings",
        currency: "EUR",
        visibility: "private",
        openingBalanceMinor: "99000",
        openingBalanceOn: "2026-02-01",
      },
    });
    expect(memberPrivateRes.statusCode).toBe(201);
    const memberPrivateId = memberPrivateRes.json().account.id as string;

    // Cross-scope parenting rejected (private child under shared parent -> 422)
    const crossScopeParentRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: member.cookie,
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": "member-cross-parent",
        "content-type": "application/json",
      },
      payload: {
        name: "Cross Scope Sub",
        kind: "subaccount",
        currency: "PLN",
        visibility: "private",
        parentAccountId: sharedId,
        openingBalanceOn: "2026-02-01",
      },
    });
    expect(crossScopeParentRes.statusCode).toBe(422);

    // Owner CANNOT see Member's private account in list, balance, patch, or archive -> 404
    const ownerList = await app.inject({
      method: "GET",
      url: "/api/v1/accounts",
      headers: { cookie: owner.cookie },
    });
    expect(ownerList.statusCode).toBe(200);
    expect(ownerList.json().accounts.map((a: { id: string }) => a.id)).toEqual([
      sharedId,
    ]);

    const ownerBalOnMemberPrivate = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${memberPrivateId}/balance?day=2026-02-10`,
      headers: { cookie: owner.cookie },
    });
    expect(ownerBalOnMemberPrivate.statusCode).toBe(404);

    await withScope(
      { workspace_id: owner.workspaceId, user_id: owner.userId, role: "owner" },
      async (tx) => {
        await expect(
          balance(tx, memberPrivateId, "2026-02-10"),
        ).rejects.toBeInstanceOf(NotFoundError);
      },
      { pool: appPool },
    );

    const ownerArchiveMemberPrivate = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${memberPrivateId}/archive`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "owner-archive-member-private",
      },
    });
    expect(ownerArchiveMemberPrivate.statusCode).toBe(404);

    // Viewer can read shared account & balance (200), but blocked from POST / PATCH / archive (403)
    const viewerList = await app.inject({
      method: "GET",
      url: "/api/v1/accounts",
      headers: {
        cookie: viewer.cookie,
        "x-workspace-id": owner.workspaceId,
      },
    });
    expect(viewerList.statusCode).toBe(200);
    expect(viewerList.json().accounts.map((a: { id: string }) => a.id)).toEqual([
      sharedId,
    ]);

    const viewerPost = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: viewer.cookie,
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": "viewer-post-blocked",
        "content-type": "application/json",
      },
      payload: {
        name: "Viewer Nope",
        kind: "cash",
        currency: "PLN",
        openingBalanceOn: "2026-02-01",
      },
    });
    expect(viewerPost.statusCode).toBe(403);

    const viewerPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${sharedId}`,
      headers: {
        origin,
        cookie: viewer.cookie,
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": "viewer-patch-blocked",
        "content-type": "application/json",
      },
      payload: {
        revision: "1",
        name: "Viewer Edit",
      },
    });
    expect(viewerPatch.statusCode).toBe(403);

    const viewerArchive = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${sharedId}/archive`,
      headers: {
        origin,
        cookie: viewer.cookie,
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": "viewer-archive-blocked",
      },
    });
    expect(viewerArchive.statusCode).toBe(403);
  });

  it("serializes concurrent A->B / B->A reparenting without 40P01 deadlocks, blocks voided-tx currency changes, maps balance overflow to 422 with rollback, and caps giant BigInt strings", async () => {
    const owner = await signUpSession("Concurrency & Edge Owner");

    // 1. Cap 200,000-digit openingBalanceMinor & revision fast with 422
    const giantDigits = "9".repeat(200_000);
    const giantStart = performance.now();
    const giantCreateRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "giant-opening-balance",
        "content-type": "application/json",
      },
      payload: {
        name: "Giant Input",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: giantDigits,
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(giantCreateRes.statusCode).toBe(422);
    expect(performance.now() - giantStart).toBeLessThan(1000);

    // 2. Concurrent Promise.all([PATCH A->B, PATCH B->A]) across 5 fresh pairs:
    //    One must succeed (200) and the other must cleanly reject with 422 ACCOUNT_PARENT_CYCLE (ZERO 500s / 40P01 deadlocks!)
    for (let round = 0; round < 5; round++) {
      const [resA, resB] = await Promise.all([
        app.inject({
          method: "POST",
          url: "/api/v1/accounts",
          headers: {
            origin,
            cookie: owner.cookie,
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `conc-a-${round}`,
            "content-type": "application/json",
          },
          payload: {
            name: `Node A-${round}`,
            kind: "checking",
            currency: "PLN",
            visibility: "shared",
            openingBalanceOn: "2026-01-01",
          },
        }),
        app.inject({
          method: "POST",
          url: "/api/v1/accounts",
          headers: {
            origin,
            cookie: owner.cookie,
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `conc-b-${round}`,
            "content-type": "application/json",
          },
          payload: {
            name: `Node B-${round}`,
            kind: "checking",
            currency: "PLN",
            visibility: "shared",
            openingBalanceOn: "2026-01-01",
          },
        }),
      ]);
      expect(resA.statusCode).toBe(201);
      expect(resB.statusCode).toBe(201);
      const idA = resA.json().account.id as string;
      const idB = resB.json().account.id as string;

      const [patchAB, patchBA] = await Promise.all([
        app.inject({
          method: "PATCH",
          url: `/api/v1/accounts/${idA}`,
          headers: {
            origin,
            cookie: owner.cookie,
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `conc-reparent-ab-${round}`,
            "content-type": "application/json",
          },
          payload: {
            revision: "1",
            parentAccountId: idB,
          },
        }),
        app.inject({
          method: "PATCH",
          url: `/api/v1/accounts/${idB}`,
          headers: {
            origin,
            cookie: owner.cookie,
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `conc-reparent-ba-${round}`,
            "content-type": "application/json",
          },
          payload: {
            revision: "1",
            parentAccountId: idA,
          },
        }),
      ]);

      const statuses = [patchAB.statusCode, patchBA.statusCode].sort();
      expect(statuses, `Round ${round} concurrent reparent statuses`).toEqual([
        200, 422,
      ]);
      const rejected = patchAB.statusCode === 422 ? patchAB : patchBA;
      expect(rejected.json().code).toBe("ACCOUNT_PARENT_CYCLE");
    }

    // 3. Account with ONLY a voided transaction rejects currency change (409 ACCOUNT_CURRENCY_IMMUTABLE)
    const voidedAcctRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "voided-currency-acct",
        "content-type": "application/json",
      },
      payload: {
        name: "Voided History Account",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "1000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(voidedAcctRes.statusCode).toBe(201);
    const voidedAcctId = voidedAcctRes.json().account.id as string;

    // Giant revision string rejected fast with 422
    const giantRevRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${voidedAcctId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "giant-revision-patch",
        "content-type": "application/json",
      },
      payload: {
        revision: giantDigits,
        name: "Nope",
      },
    });
    expect(giantRevRes.statusCode).toBe(422);

    await withScope(
      { workspace_id: owner.workspaceId, user_id: owner.userId, role: "owner" },
      async (tx) => {
        const accRow = await tx.client.query<{
          scope_id: string;
          owner_user_id: string;
          visibility: string;
        }>(
          "SELECT scope_id, owner_user_id, visibility FROM public.accounts WHERE id = $1::uuid",
          [voidedAcctId],
        );
        const s = accRow.rows[0]!;
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, status, voided_at
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-01-05', 500, 'PLN', 'voided', now())`,
          [
            owner.workspaceId,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            voidedAcctId,
          ],
        );
      },
      { pool: appPool },
    );

    const voidedCurrencyPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${voidedAcctId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "voided-currency-change",
        "content-type": "application/json",
      },
      payload: {
        revision: "1",
        currency: "EUR",
      },
    });
    expect(voidedCurrencyPatch.statusCode).toBe(409);
    expect(voidedCurrencyPatch.json().code).toBe("ACCOUNT_CURRENCY_IMMUTABLE");

    // 4. Setting openingBalanceMinor to PG_BIGINT_MAX when a +100 posted transaction exists
    //    must return 422 MONEY_OVERFLOW and roll back the update cleanly!
    const overflowAcctRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "overflow-sum-acct",
        "content-type": "application/json",
      },
      payload: {
        name: "Overflow Test Account",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "1000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(overflowAcctRes.statusCode).toBe(201);
    const overflowAcctId = overflowAcctRes.json().account.id as string;

    await withScope(
      { workspace_id: owner.workspaceId, user_id: owner.userId, role: "owner" },
      async (tx) => {
        const accRow = await tx.client.query<{
          scope_id: string;
          owner_user_id: string;
          visibility: string;
        }>(
          "SELECT scope_id, owner_user_id, visibility FROM public.accounts WHERE id = $1::uuid",
          [overflowAcctId],
        );
        const s = accRow.rows[0]!;
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, status
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-01-02', 100, 'PLN', 'posted')`,
          [
            owner.workspaceId,
            s.scope_id,
            s.owner_user_id,
            s.visibility,
            overflowAcctId,
          ],
        );
      },
      { pool: appPool },
    );

    const overflowPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${overflowAcctId}`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "overflow-opening-patch",
        "content-type": "application/json",
      },
      payload: {
        revision: "1",
        openingBalanceMinor: PG_BIGINT_MAX.toString(),
      },
    });
    expect(overflowPatch.statusCode).toBe(422);
    expect(overflowPatch.json().code).toBe("MONEY_OVERFLOW");

    // Verify rollback preserved original openingBalanceMinor (1000) and balance (1100)
    const afterOverflowBal = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${overflowAcctId}/balance?day=2026-01-10`,
      headers: { cookie: owner.cookie },
    });
    expect(afterOverflowBal.statusCode).toBe(200);
    expect(afterOverflowBal.json().minor).toBe("1100");
  });

  it("upgrades cleanly from migrations 001..006 to 007_ledger.sql", async () => {
    const upgradeDbUrl = await db.createFreshDatabase();
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-007-upgrade-"),
    );

    try {
      const allMigrations = await loadMigrationFiles(getDefaultMigrationsDir());
      const pre007 = allMigrations.filter((m) => m.version <= 6);
      expect(pre007.map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6]);

      for (const m of pre007) {
        await fs.copyFile(m.filePath, path.join(tmpDir, m.name));
      }

      const preMig = await migrate({
        connectionString: upgradeDbUrl,
        migrationsDir: tmpDir,
      });
      expect(preMig.appliedVersions).toEqual([1, 2, 3, 4, 5, 6]);

      const upgraded = await migrate({ connectionString: upgradeDbUrl });
      expect(upgraded.appliedVersions).toEqual(
        await getExpectedMigrationVersions(),
      );
      expect(upgraded.appliedVersions).toContain(7);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});
