import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  allocateLargestRemainder,
  allocateZeroNetByRate,
  post,
  split,
} from "../../packages/core/src/ledger.js";
import {
  balance,
  MoneyOverflowError,
  PG_BIGINT_MAX,
} from "../../packages/core/src/money.js";
import type { BankRow, Quote } from "../../packages/core/src/ports.js";
import {
  ConflictError,
  ValidationError,
} from "../../packages/core/src/types.js";
import { NbpTableAProvider } from "../../packages/country-packs/pl/fx.js";
import {
  getExpectedMigrationVersions,
  loadMigrationFiles,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import {
  createOfflineMockAgent,
  EcbExrProvider,
  NBP_API_ORIGIN,
} from "../../packages/providers/src/fx.js";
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

const NBP_FIXTURE_USD_41512 = JSON.stringify([
  {
    table: "A",
    no: "002/A/NBP/2025",
    effectiveDate: "2025-01-03",
    rates: [
      { currency: "dolar amerykański", code: "USD", mid: 4.1512 },
      { currency: "euro", code: "EUR", mid: 4.273 },
    ],
  },
]);

describe("M1-11 · Largest-remainder FX allocation math", () => {
  it("allocates -100n across [-33n, -33n, -34n] preserving exact sum -100n", () => {
    const allocated = allocateLargestRemainder(-100n, [-33n, -33n, -34n]);
    expect(allocated).toEqual([-33n, -33n, -34n]);
    const sum = allocated.reduce((acc, v) => acc + v, 0n);
    expect(sum).toBe(-100n);
  });

  it("distributes non-1:1 FX remainders deterministically with tie-break by index order", () => {
    // 1/3 equal negative split: -10n across [-10n, -10n, -10n] -> tie broken by index order
    const negThird = allocateLargestRemainder(-10n, [-10n, -10n, -10n]);
    expect(negThird).toEqual([-4n, -3n, -3n]);
    expect(negThird.reduce((a, b) => a + b, 0n)).toBe(-10n);

    // Odd symmetry for positive income split
    const posThird = allocateLargestRemainder(10n, [10n, 10n, 10n]);
    expect(posThird).toEqual([4n, 3n, 3n]);
    expect(posThird.reduce((a, b) => a + b, 0n)).toBe(10n);

    // -100.00 USD (-10000n) at 4.1512 -> -41512n PLN across [-3333n, -3333n, -3334n]
    const usdToPlnLarge = allocateLargestRemainder(-41512n, [
      -3333n,
      -3333n,
      -3334n,
    ]);
    expect(usdToPlnLarge.reduce((a, b) => a + b, 0n)).toBe(-41512n);

    // -0.30 USD (-30n) at 4.1512 -> -125n PLN across 3 equal parts [-10n, -10n, -10n]
    // 125 / 3 = 41 rem 2 -> first two indices get extra penny in index order
    const equalThreeWay = allocateLargestRemainder(-125n, [-10n, -10n, -10n]);
    expect(equalThreeWay).toEqual([-42n, -42n, -41n]);
    expect(equalThreeWay.reduce((a, b) => a + b, 0n)).toBe(-125n);

    // Non-tie remainders: -100n USD at 4.1512 -> -415n PLN across [-33n, -33n, -34n]
    // Exact: -136.95, -136.95, -141.10 -> remainders 95, 95, 10 -> top 2 get extra penny
    const nonTie = allocateLargestRemainder(-415n, [-33n, -33n, -34n]);
    expect(nonTie).toEqual([-137n, -137n, -141n]);
    expect(nonTie.reduce((a, b) => a + b, 0n)).toBe(-415n);

    // Mixed-sign split: [-50n, +20n] (sum -30n), target -10n -> exact -16.667 and +6.667 -> [-17n, +7n]
    const mixed = allocateLargestRemainder(-10n, [-50n, 20n]);
    expect(mixed).toEqual([-17n, 7n]);
    expect(mixed.reduce((a, b) => a + b, 0n)).toBe(-10n);
  });

  it("handles 0n sums, empty inputs, and PG bigint overflow safely", () => {
    expect(allocateLargestRemainder(0n, [0n, 0n])).toEqual([0n, 0n]);
    expect(allocateLargestRemainder(0n, [50n, -50n])).toEqual([0n, 0n]);
    expect(allocateLargestRemainder(0n, [-33n, -33n, -34n])).toEqual([
      0n,
      0n,
      0n,
    ]);

    expect(() => allocateLargestRemainder(-100n, [])).toThrow(ValidationError);
    expect(() => allocateLargestRemainder(-100n, [50n, -50n])).toThrow(
      ValidationError,
    );
    expect(() =>
      allocateLargestRemainder(PG_BIGINT_MAX + 1n, [1n]),
    ).toThrow(MoneyOverflowError);
    expect(() =>
      allocateLargestRemainder(100n, [PG_BIGINT_MAX + 1n]),
    ).toThrow(MoneyOverflowError);
  });

  it("allocates zero-net offsetting foreign-currency splits by frozen FX rate preserving exact 0n sum", () => {
    const exactOffset = allocateZeroNetByRate(
      [-5000n, 5000n],
      "USD",
      "PLN",
      { n: 5189n, d: 1250n },
    );
    expect(exactOffset).toEqual([-20756n, 20756n]);
    expect(exactOffset.reduce((a, b) => a + b, 0n)).toBe(0n);

    // 3-part zero-net split at 1/3 rate: exact shares -3.333, -3.333, +6.667 -> reconciled to [-3n, -3n, +6n]
    const threeWay = allocateZeroNetByRate(
      [-10n, -10n, 20n],
      "USD",
      "PLN",
      { n: 1n, d: 3n },
    );
    expect(threeWay).toEqual([-3n, -3n, 6n]);
    expect(threeWay.reduce((a, b) => a + b, 0n)).toBe(0n);

    // Symmetric fractional rounding on [-5001n, +5001n] at 4.1512
    const symOffset = allocateZeroNetByRate(
      [-5001n, 5001n],
      "USD",
      "PLN",
      { n: 5189n, d: 1250n },
    );
    expect(symOffset).toEqual([-20760n, 20760n]);
    expect(symOffset.reduce((a, b) => a + b, 0n)).toBe(0n);

    expect(() =>
      allocateZeroNetByRate([-10n, 5n], "USD", "PLN", { n: 4n, d: 1n }),
    ).toThrow(ValidationError);
  });
});

describe("M1-11 · Posting, splitting, idempotency, keyset pagination, versioning & RLS (PG 18.7 + API)", () => {
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let keyring: ReturnType<typeof createKeyring>;
  let mockAgent: ReturnType<typeof createOfflineMockAgent>;

  const baseUrl = "http://localhost:3000";

  async function signUpUser(name: string): Promise<{
    userId: string;
    workspaceId: string;
    jar: Map<string, string>;
    csrfToken: string;
  }> {
    const email = `tx-${crypto.randomBytes(6).toString("hex")}@tresorium.test`;
    const password = `TxTest!-${crypto.randomBytes(8).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: baseUrl,
        "content-type": "application/json",
      },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);

    const signUpBody = signUpRes.json() as { user: { id: string } };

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

    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(prefsRes.statusCode).toBe(200);
    const { workspaceId } = prefsRes.json() as { workspaceId: string };

    return {
      userId: signUpBody.user.id,
      workspaceId,
      jar,
      csrfToken,
    };
  }

  async function apiPost(
    user: { jar: Map<string, string>; csrfToken: string },
    url: string,
    payload: Record<string, unknown>,
    idempotencyKey = `key-${crypto.randomUUID()}`,
    extraHeaders: Record<string, string> = {},
  ) {
    return app.inject({
      method: "POST",
      url,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": idempotencyKey,
        "content-type": "application/json",
        ...extraHeaders,
      },
      payload,
    });
  }

  async function apiPatch(
    user: { jar: Map<string, string>; csrfToken: string },
    url: string,
    payload: Record<string, unknown>,
    idempotencyKey = `key-${crypto.randomUUID()}`,
    extraHeaders: Record<string, string> = {},
  ) {
    return app.inject({
      method: "PATCH",
      url,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": idempotencyKey,
        "content-type": "application/json",
        ...extraHeaders,
      },
      payload,
    });
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toContain(9);
    const expectedVersions = await getExpectedMigrationVersions();
    expect(appliedVersions).toEqual(expectedVersions);

    adminPool = db.createPool();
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

    mockAgent = createOfflineMockAgent();
    const nbpPool = mockAgent.get(NBP_API_ORIGIN);
    nbpPool
      .intercept({
        path: /^\/api\/exchangerates\/tables\/a\//i,
        method: "GET",
      })
      .reply(200, NBP_FIXTURE_USD_41512, {
        headers: { "content-type": "application/json" },
      })
      .persist();

    const nbpProvider = new NbpTableAProvider({ dispatcher: mockAgent });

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
      fxOptions: {
        nbpProvider,
      },
      authOptions: {
        baseURL: baseUrl,
        trustedOrigins: [baseUrl],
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
    await mockAgent?.close();
    await db?.cleanup();
  }, 60_000);

  it("supports clean upgrade path from 001..008 to 009_posting.sql preserving pre-upgrade rows", async () => {
    const upgradeDbUrl = await db.createFreshDatabase();
    const allMigrations = await loadMigrationFiles();
    const preDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-m11-upgrade-"),
    );

    try {
      for (const m of allMigrations) {
        if (m.version <= 8) {
          await fs.writeFile(path.join(preDir, m.name), m.sql, "utf8");
        }
      }

      const preRes = await migrate({
        connectionString: upgradeDbUrl,
        migrationsDir: preDir,
      });
      expect(preRes.appliedVersions).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

      const upgradeAdmin = db.createPool(upgradeDbUrl);
      const wsId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      await upgradeAdmin.query(
        "INSERT INTO public.workspaces (id, kind, base_currency, timezone, country) VALUES ($1::uuid, 'personal', 'PLN', 'Europe/Warsaw', 'PL')",
        [wsId],
      );
      await upgradeAdmin.query(
        "INSERT INTO public.memberships (workspace_id, user_id, role, status) VALUES ($1::uuid, $2::uuid, 'owner', 'active')",
        [wsId, userId],
      );
      const scopeRes = await upgradeAdmin.query<{ id: string }>(
        "INSERT INTO public.scopes (workspace_id, owner_user_id, visibility) VALUES ($1::uuid, $2::uuid, 'shared') RETURNING id",
        [wsId, userId],
      );
      const scopeId = scopeRes.rows[0]!.id;
      const accRes = await upgradeAdmin.query<{ id: string }>(
        `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Pre-Upgrade Checking', 'checking', 'PLN', 1000, '2025-01-01')
         RETURNING id`,
        [wsId, scopeId, userId],
      );
      const accountId = accRes.rows[0]!.id;
      await upgradeAdmin.query(
        `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, payee, title)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2025-01-02', -500, 'PLN', 'Bakery', 'Bread')`,
        [wsId, scopeId, userId, accountId],
      );

      // Upgrade in place to 009_posting.sql
      const postRes = await migrate({ connectionString: upgradeDbUrl });
      expect(postRes.appliedVersions).toContain(9);

      // Verify all 9 domain tables exist and pre-upgrade transaction survived
      const tablesRes = await upgradeAdmin.query<{ tablename: string }>(
        `SELECT tablename
         FROM pg_catalog.pg_tables
         WHERE schemaname = 'public'
           AND tablename = ANY($1::text[])
         ORDER BY tablename ASC`,
        [
          [
            "categories",
            "splits",
            "transfer_pairs",
            "tags",
            "transaction_tags",
            "rules",
            "import_batches",
            "import_rows",
            "mapping_templates",
          ],
        ],
      );
      expect(tablesRes.rows.map((r) => r.tablename)).toEqual([
        "categories",
        "import_batches",
        "import_rows",
        "mapping_templates",
        "rules",
        "splits",
        "tags",
        "transaction_tags",
        "transfer_pairs",
      ]);

      const txCheck = await upgradeAdmin.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM public.transactions WHERE account_id = $1::uuid",
        [accountId],
      );
      expect(Number(txCheck.rows[0]?.cnt)).toBe(1);
    } finally {
      await fs.rm(preDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("core post() & split() preserve -100n -> [-33n, -33n, -34n], inherit parent scope, reject diff 1 without mutating existing splits, and allocate FX remainder by order", async () => {
    const owner = await signUpUser("Core Ledger Owner");
    const ctx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };

    // Create shared PLN account, shared USD account, and 3 shared categories via API
    const plnAccRes = await apiPost(owner, "/api/v1/accounts", {
      name: "Shared PLN",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "10000",
      openingBalanceOn: "2025-01-01",
    });
    expect(plnAccRes.statusCode).toBe(201);
    const plnAccount = (plnAccRes.json() as { account: { id: string; scopeId: string; ownerUserId: string; visibility: string } }).account;

    const usdAccRes = await apiPost(owner, "/api/v1/accounts", {
      name: "Shared USD",
      kind: "checking",
      currency: "USD",
      visibility: "shared",
      openingBalanceMinor: "1000",
      openingBalanceOn: "2025-01-01",
    });
    expect(usdAccRes.statusCode).toBe(201);
    const usdAccount = (usdAccRes.json() as { account: { id: string } }).account;

    const catIds: string[] = [];
    for (const name of ["Groceries", "Household", "Transport"]) {
      const catRes = await apiPost(owner, "/api/v1/categories", {
        name,
        kind: "expense",
        visibility: "shared",
      });
      expect(catRes.statusCode).toBe(201);
      catIds.push((catRes.json() as { category: { id: string } }).category.id);
    }

    await withScope(
      ctx,
      async (tx) => {
        const identityQuote: Quote = {
          instrument: "PLN/PLN",
          currency: "PLN",
          value: { n: 1n, d: 1n },
          at: "2025-01-03T00:00:00.000Z",
          source: "identity",
          basis: "fixing",
        };
        const row: BankRow = {
          sourceId: "core-pln-1",
          booked: "2025-01-03",
          occurred: "2025-01-03",
          amount: { minor: -100n, currency: "PLN" },
          payee: "Market",
          title: "Weekly basket",
        };
        const txId = await post(tx, plnAccount.id, row, identityQuote);
        expect(txId).toMatch(/^[0-9a-f-]{36}$/i);

        // Split -100n into -33n, -33n, -34n
        await split(tx, txId, [
          { category: catIds[0]!, minor: -33n },
          { category: catIds[1]!, minor: -33n },
          { category: catIds[2]!, minor: -34n },
        ]);

        const splitRows = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: string;
          position: number;
          amount_minor: string;
          base_amount_minor: string;
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility, position,
                  amount_minor::text AS amount_minor,
                  base_amount_minor::text AS base_amount_minor
           FROM public.splits
           WHERE transaction_id = $1::uuid
           ORDER BY position ASC`,
          [txId],
        );
        expect(splitRows.rows).toHaveLength(3);
        const sum = splitRows.rows.reduce(
          (acc, r) => acc + BigInt(r.amount_minor),
          0n,
        );
        expect(sum).toBe(-100n);
        const baseSum = splitRows.rows.reduce(
          (acc, r) => acc + BigInt(r.base_amount_minor),
          0n,
        );
        expect(baseSum).toBe(-100n);

        // Every split strictly inherits parent scope columns
        for (const sr of splitRows.rows) {
          expect(sr.workspace_id).toBe(owner.workspaceId);
          expect(sr.scope_id).toBe(plnAccount.scopeId);
          expect(sr.owner_user_id).toBe(plnAccount.ownerUserId);
          expect(sr.visibility).toBe("shared");
        }

        // Difference of 1 (-33, -33, -33 = -99 != -100) throws ValidationError and leaves splits untouched
        await expect(
          split(tx, txId, [
            { category: catIds[0]!, minor: -33n },
            { category: catIds[1]!, minor: -33n },
            { category: catIds[2]!, minor: -33n },
          ]),
        ).rejects.toBeInstanceOf(ValidationError);

        const afterBadSplit = await tx.client.query<{ amount_minor: string }>(
          "SELECT amount_minor::text AS amount_minor FROM public.splits WHERE transaction_id = $1::uuid ORDER BY position ASC",
          [txId],
        );
        expect(afterBadSplit.rows.map((r) => BigInt(r.amount_minor))).toEqual([
          -33n,
          -33n,
          -34n,
        ]);

        // Duplicate source_id on same account throws ConflictError
        await expect(
          post(tx, plnAccount.id, row, identityQuote),
        ).rejects.toBeInstanceOf(ConflictError);

        // Multi-currency USD -> PLN FX remainder tie-break by order:
        // -30n USD at 4.1512 -> roundRatio(-30 * 41512, 10000) = -125n PLN
        // Equal splits [-10n, -10n, -10n] USD -> [-42n, -42n, -41n] PLN
        const usdQuote: Quote = {
          instrument: "USD/PLN",
          currency: "PLN",
          value: { n: 41512n, d: 10000n },
          at: "2025-01-03T12:00:00.000Z",
          source: "nbp:a",
          basis: "fixing",
        };
        const usdTxId = await post(
          tx,
          usdAccount.id,
          {
            sourceId: "core-usd-1",
            booked: "2025-01-03",
            occurred: "2025-01-03",
            amount: { minor: -30n, currency: "USD" },
            payee: "Cloud Vendor",
            title: "Shared infra",
          },
          usdQuote,
        );
        await split(tx, usdTxId, [
          { category: catIds[0]!, minor: -10n },
          { category: catIds[1]!, minor: -10n },
          { category: catIds[2]!, minor: -10n },
        ]);

        const usdSplits = await tx.client.query<{
          amount_minor: string;
          base_amount_minor: string;
        }>(
          `SELECT amount_minor::text AS amount_minor,
                  base_amount_minor::text AS base_amount_minor
           FROM public.splits
           WHERE transaction_id = $1::uuid
           ORDER BY position ASC`,
          [usdTxId],
        );
        expect(usdSplits.rows.map((r) => BigInt(r.amount_minor))).toEqual([
          -10n,
          -10n,
          -10n,
        ]);
        const usdBaseParts = usdSplits.rows.map((r) =>
          BigInt(r.base_amount_minor),
        );
        expect(usdBaseParts).toEqual([-42n, -42n, -41n]);
        expect(usdBaseParts.reduce((a, b) => a + b, 0n)).toBe(-125n);
      },
      { pool: appPool },
    );
  });

  it("enforces HTTP split 422 preserving prior parts, Idempotency-Key deduplication, keyset cursor pagination on tie dates, versioned PATCH, and soft void", async () => {
    const owner = await signUpUser("HTTP Ledger Owner");

    // Create shared PLN account & USD account
    const plnAccRes = await apiPost(owner, "/api/v1/accounts", {
      name: "Main PLN",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "1000",
      openingBalanceOn: "2025-01-01",
    });
    expect(plnAccRes.statusCode).toBe(201);
    const plnAccountId = (plnAccRes.json() as { account: { id: string } })
      .account.id;

    const usdAccRes = await apiPost(owner, "/api/v1/accounts", {
      name: "FX USD",
      kind: "checking",
      currency: "USD",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });
    expect(usdAccRes.statusCode).toBe(201);
    const usdAccountId = (usdAccRes.json() as { account: { id: string } })
      .account.id;

    // Create 3 categories
    const cats: Array<{ id: string; name: string }> = [];
    for (const name of ["Food", "Home", "Misc"]) {
      const res = await apiPost(owner, "/api/v1/categories", {
        name,
        kind: "expense",
        visibility: "shared",
      });
      expect(res.statusCode).toBe(201);
      cats.push((res.json() as { category: { id: string; name: string } }).category);
    }

    // 1. Two POST /api/v1/transactions calls with the SAME Idempotency-Key -> exactly ONE row in DB
    const idemKey = `tx-create-idem-${crypto.randomUUID()}`;
    const createPayload = {
      accountId: plnAccountId,
      bookedOn: "2025-01-03",
      occurredOn: "2025-01-03",
      amountMinor: "-100",
      payee: "Local Store",
      title: "Groceries & supplies",
      categoryId: cats[0]!.id,
    };

    const firstPost = await apiPost(
      owner,
      "/api/v1/transactions",
      createPayload,
      idemKey,
    );
    expect(firstPost.statusCode).toBe(201);
    expect(firstPost.headers["idempotency-replayed"]).toBeUndefined();
    const firstTx = (
      firstPost.json() as {
        transaction: {
          id: string;
          amountMinor: string;
          baseAmountMinor: string;
          revision: string;
          splits: unknown[];
        };
      }
    ).transaction;
    expect(firstTx.amountMinor).toBe("-100");
    expect(firstTx.baseAmountMinor).toBe("-100");
    expect(firstTx.revision).toBe("1");

    const secondPost = await apiPost(
      owner,
      "/api/v1/transactions",
      createPayload,
      idemKey,
    );
    expect(secondPost.statusCode).toBe(201);
    expect(secondPost.headers["idempotency-replayed"]).toBe("true");
    const secondTx = (
      secondPost.json() as { transaction: { id: string } }
    ).transaction;
    expect(secondTx.id).toBe(firstTx.id);

    // Same Idempotency-Key with different payload -> 409 IDEMPOTENCY_CONFLICT
    const conflictPost = await apiPost(
      owner,
      "/api/v1/transactions",
      { ...createPayload, amountMinor: "-200" },
      idemKey,
    );
    expect(conflictPost.statusCode).toBe(409);

    // Confirm DB contains exactly ONE transaction for this account
    const dbCount = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.transactions WHERE account_id = $1::uuid",
      [plnAccountId],
    );
    expect(Number(dbCount.rows[0]?.cnt)).toBe(1);

    // 2. Valid HTTP split -100 -> [-33, -33, -34]
    const splitOkRes = await apiPost(
      owner,
      `/api/v1/transactions/${firstTx.id}/split`,
      {
        revision: firstTx.revision,
        parts: [
          { categoryId: cats[0]!.id, amountMinor: "-33", note: "Part A" },
          { categoryId: cats[1]!.id, amountMinor: "-33", note: "Part B" },
          { categoryId: cats[2]!.id, amountMinor: "-34", note: "Part C" },
        ],
      },
    );
    expect(splitOkRes.statusCode).toBe(200);
    const splitOkTx = (
      splitOkRes.json() as {
        transaction: {
          id: string;
          revision: string;
          categoryId: string | null;
          splits: Array<{
            position: number;
            categoryId: string;
            amountMinor: string;
            baseAmountMinor: string;
            note: string | null;
          }>;
        };
      }
    ).transaction;
    expect(splitOkTx.revision).toBe("2");
    expect(splitOkTx.categoryId).toBeNull();
    expect(splitOkTx.splits).toHaveLength(3);
    const httpSplitSum = splitOkTx.splits.reduce(
      (acc, s) => acc + BigInt(s.amountMinor),
      0n,
    );
    expect(httpSplitSum).toBe(-100n);

    // 3. Invalid HTTP split (difference of 1: -33, -33, -33 = -99 != -100) -> 422 AND previous splits unchanged!
    const splitBadRes = await apiPost(
      owner,
      `/api/v1/transactions/${firstTx.id}/split`,
      {
        revision: splitOkTx.revision,
        parts: [
          { categoryId: cats[0]!.id, amountMinor: "-33" },
          { categoryId: cats[1]!.id, amountMinor: "-33" },
          { categoryId: cats[2]!.id, amountMinor: "-33" },
        ],
      },
    );
    expect(splitBadRes.statusCode).toBe(422);
    expect((splitBadRes.json() as { code: string }).code).toBe(
      "SPLIT_SUM_MISMATCH",
    );

    const afterBadList = await app.inject({
      method: "GET",
      url: `/api/v1/transactions?accountId=${plnAccountId}`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(afterBadList.statusCode).toBe(200);
    const preservedTx = (
      afterBadList.json() as {
        transactions: Array<{
          id: string;
          revision: string;
          splits: Array<{ amountMinor: string; note: string | null }>;
        }>;
      }
    ).transactions.find((t) => t.id === firstTx.id)!;
    expect(preservedTx.revision).toBe("2");
    expect(preservedTx.splits.map((s) => s.amountMinor)).toEqual([
      "-33",
      "-33",
      "-34",
    ]);
    expect(preservedTx.splits.map((s) => s.note)).toEqual([
      "Part A",
      "Part B",
      "Part C",
    ]);

    // 4. Multi-currency HTTP POST + inline atomic splits (USD -> PLN via offline NBP 4.1512)
    const usdPostRes = await apiPost(owner, "/api/v1/transactions", {
      accountId: usdAccountId,
      bookedOn: "2025-01-03",
      amountMinor: "-30",
      payee: "SaaS",
      title: "Team tool",
      splits: [
        { categoryId: cats[0]!.id, amountMinor: "-10" },
        { categoryId: cats[1]!.id, amountMinor: "-10" },
        { categoryId: cats[2]!.id, amountMinor: "-10" },
      ],
    });
    expect(usdPostRes.statusCode).toBe(201);
    const usdTx = (
      usdPostRes.json() as {
        transaction: {
          currency: string;
          baseCurrency: string;
          amountMinor: string;
          baseAmountMinor: string;
          fxSnapshotId: string | null;
          splits: Array<{ amountMinor: string; baseAmountMinor: string }>;
        };
      }
    ).transaction;
    expect(usdTx.currency).toBe("USD");
    expect(usdTx.baseCurrency).toBe("PLN");
    expect(usdTx.amountMinor).toBe("-30");
    expect(usdTx.baseAmountMinor).toBe("-125");
    expect(usdTx.fxSnapshotId).toBeTruthy();
    expect(usdTx.splits.map((s) => s.baseAmountMinor)).toEqual([
      "-42",
      "-42",
      "-41",
    ]);

    // 5. Versioned PATCH: stale revision -> 409; changing amount on split tx without splits -> 422; valid PATCH -> 200
    const stalePatch = await apiPatch(
      owner,
      `/api/v1/transactions/${firstTx.id}`,
      {
        revision: "1",
        payee: "Stale Update",
      },
    );
    expect(stalePatch.statusCode).toBe(409);

    const amountMismatchPatch = await apiPatch(
      owner,
      `/api/v1/transactions/${firstTx.id}`,
      {
        revision: "2",
        amountMinor: "-150",
      },
    );
    expect(amountMismatchPatch.statusCode).toBe(422);

    const validPatch = await apiPatch(
      owner,
      `/api/v1/transactions/${firstTx.id}`,
      {
        revision: "2",
        payee: "Updated Store",
        title: "Updated basket",
      },
    );
    expect(validPatch.statusCode).toBe(200);
    const patchedTx = (
      validPatch.json() as {
        transaction: { revision: string; payee: string; title: string };
      }
    ).transaction;
    expect(patchedTx.revision).toBe("3");
    expect(patchedTx.payee).toBe("Updated Store");
    expect(patchedTx.title).toBe("Updated basket");

    // 6. Keyset cursor pagination on (booked_on DESC, id DESC) with tie dates across page boundaries
    const createdIds: string[] = [firstTx.id];
    const tieDates = [
      "2025-01-05",
      "2025-01-05",
      "2025-01-05",
      "2025-01-04",
      "2025-01-04",
      "2025-01-02",
    ];
    for (let i = 0; i < tieDates.length; i++) {
      const res = await apiPost(owner, "/api/v1/transactions", {
        accountId: plnAccountId,
        bookedOn: tieDates[i]!,
        amountMinor: `-${10 * (i + 1)}`,
        payee: `Payee ${i}`,
        title: `Entry ${i}`,
        categoryId: cats[i % cats.length]!.id,
      });
      expect(res.statusCode).toBe(201);
      createdIds.push((res.json() as { transaction: { id: string } }).transaction.id);
    }

    const collected: Array<{ id: string; bookedOn: string }> = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs = new URLSearchParams({
        accountId: plnAccountId,
        limit: "2",
      });
      if (cursor) qs.set("cursor", cursor);
      const pageRes = await app.inject({
        method: "GET",
        url: `/api/v1/transactions?${qs.toString()}`,
        headers: { cookie: toCookieHeader(owner.jar) },
      });
      expect(pageRes.statusCode).toBe(200);
      const pageJson = pageRes.json() as {
        transactions: Array<{ id: string; bookedOn: string }>;
        nextCursor: string | null;
      };
      collected.push(...pageJson.transactions);
      cursor = pageJson.nextCursor;
      pages += 1;
      expect(pages).toBeLessThanOrEqual(10);
    } while (cursor !== null);

    // Zero duplicates, zero skips, exact strict (bookedOn DESC, id DESC) order
    expect(collected.map((t) => t.id).sort()).toEqual([...createdIds].sort());
    expect(new Set(collected.map((t) => t.id)).size).toBe(createdIds.length);
    for (let i = 1; i < collected.length; i++) {
      const prev = collected[i - 1]!;
      const curr = collected[i]!;
      const validOrder =
        prev.bookedOn > curr.bookedOn ||
        (prev.bookedOn === curr.bookedOn && prev.id > curr.id);
      expect(validOrder).toBe(true);
    }

    // Category filter matches transactions categorized via splits too
    const catFilterRes = await app.inject({
      method: "GET",
      url: `/api/v1/transactions?accountId=${plnAccountId}&categoryId=${cats[2]!.id}`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(catFilterRes.statusCode).toBe(200);
    const catFilteredIds = (
      catFilterRes.json() as { transactions: Array<{ id: string }> }
    ).transactions.map((t) => t.id);
    expect(catFilteredIds).toContain(firstTx.id);

    // 7. Void removes amount from balance() while preserving DB row (no hard delete)
    const beforeBalRes = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${plnAccountId}/balance?day=2025-01-10`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(beforeBalRes.statusCode).toBe(200);
    const beforeMinor = BigInt(
      (beforeBalRes.json() as { minor: string }).minor,
    );

    // Stale revision on void -> 409
    const staleVoid = await apiPost(
      owner,
      `/api/v1/transactions/${firstTx.id}/void`,
      { revision: "1" },
    );
    expect(staleVoid.statusCode).toBe(409);

    const voidRes = await apiPost(
      owner,
      `/api/v1/transactions/${firstTx.id}/void`,
      { revision: "3" },
    );
    expect(voidRes.statusCode).toBe(200);
    const voidedTx = (
      voidRes.json() as {
        transaction: {
          status: string;
          voidedAt: string | null;
          revision: string;
        };
      }
    ).transaction;
    expect(voidedTx.status).toBe("voided");
    expect(voidedTx.voidedAt).not.toBeNull();
    expect(voidedTx.revision).toBe("4");

    // Editing or splitting a voided tx is rejected with 409
    const patchVoided = await apiPatch(
      owner,
      `/api/v1/transactions/${firstTx.id}`,
      { revision: "4", payee: "Nope" },
    );
    expect(patchVoided.statusCode).toBe(409);

    const splitVoided = await apiPost(
      owner,
      `/api/v1/transactions/${firstTx.id}/split`,
      {
        revision: "4",
        parts: [{ categoryId: cats[0]!.id, amountMinor: "-100" }],
      },
    );
    expect(splitVoided.statusCode).toBe(409);

    // Balance increases by +100n (the voided -100n expense is excluded)
    const afterBalRes = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${plnAccountId}/balance?day=2025-01-10`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(afterBalRes.statusCode).toBe(200);
    expect(BigInt((afterBalRes.json() as { minor: string }).minor)).toBe(
      beforeMinor + 100n,
    );

    // Core balance() directly confirms the exact same result
    const coreBal = await withScope(
      {
        workspace_id: owner.workspaceId,
        user_id: owner.userId,
        role: "owner",
      },
      (tx) => balance(tx, plnAccountId, "2025-01-10"),
      { pool: appPool },
    );
    expect(coreBal.minor).toBe(beforeMinor + 100n);

    // Default list hides voided; includeVoided=true returns preserved row
    const defaultList = await app.inject({
      method: "GET",
      url: `/api/v1/transactions?accountId=${plnAccountId}`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(
      (defaultList.json() as { transactions: Array<{ id: string }> }).transactions.map(
        (t) => t.id,
      ),
    ).not.toContain(firstTx.id);

    const withVoidedList = await app.inject({
      method: "GET",
      url: `/api/v1/transactions?accountId=${plnAccountId}&includeVoided=true`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(
      (
        withVoidedList.json() as { transactions: Array<{ id: string }> }
      ).transactions.map((t) => t.id),
    ).toContain(firstTx.id);
  });

  it("enforces private scope isolation (Owner cannot access Member private tx) and viewer read-only RBAC", async () => {
    const owner = await signUpUser("Workspace Owner");
    const member = await signUpUser("Workspace Member");
    const viewer = await signUpUser("Workspace Viewer");

    // Add member & viewer to owner's workspace
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'member', 'active'),
              ($1::uuid, $3::uuid, 'viewer', 'active')`,
      [owner.workspaceId, member.userId, viewer.userId],
    );

    const wsHeader = { "x-workspace-id": owner.workspaceId };

    // Shared account & category created by Owner
    const sharedAccRes = await apiPost(
      owner,
      "/api/v1/accounts",
      {
        name: "Household Shared",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "5000",
        openingBalanceOn: "2025-01-01",
      },
      undefined,
      wsHeader,
    );
    expect(sharedAccRes.statusCode).toBe(201);
    const sharedAccId = (sharedAccRes.json() as { account: { id: string } })
      .account.id;

    const sharedCatRes = await apiPost(
      owner,
      "/api/v1/categories",
      { name: "Shared Bills", kind: "expense", visibility: "shared" },
      undefined,
      wsHeader,
    );
    expect(sharedCatRes.statusCode).toBe(201);
    const sharedCatId = (sharedCatRes.json() as { category: { id: string } })
      .category.id;

    // Member creates a PRIVATE account, PRIVATE category, and PRIVATE transaction inside Owner's workspace
    const memberPrivAccRes = await apiPost(
      member,
      "/api/v1/accounts",
      {
        name: "Member Secret Cash",
        kind: "cash",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "2000",
        openingBalanceOn: "2025-01-01",
      },
      undefined,
      wsHeader,
    );
    expect(memberPrivAccRes.statusCode).toBe(201);
    const memberPrivAccId = (
      memberPrivAccRes.json() as { account: { id: string } }
    ).account.id;

    const memberPrivCatRes = await apiPost(
      member,
      "/api/v1/categories",
      { name: "Member Secret Cat", kind: "expense", visibility: "private" },
      undefined,
      wsHeader,
    );
    expect(memberPrivCatRes.statusCode).toBe(201);
    const memberPrivCatId = (
      memberPrivCatRes.json() as { category: { id: string } }
    ).category.id;

    // Cross-scope category (private category on shared account) is rejected with 422
    const crossScopeRes = await apiPost(
      member,
      "/api/v1/transactions",
      {
        accountId: sharedAccId,
        bookedOn: "2025-01-03",
        amountMinor: "-50",
        categoryId: memberPrivCatId,
      },
      undefined,
      wsHeader,
    );
    expect(crossScopeRes.statusCode).toBe(422);

    const memberPrivTxRes = await apiPost(
      member,
      "/api/v1/transactions",
      {
        accountId: memberPrivAccId,
        bookedOn: "2025-01-03",
        amountMinor: "-250",
        payee: "Private Gift",
        title: "Surprise",
        categoryId: memberPrivCatId,
      },
      undefined,
      wsHeader,
    );
    expect(memberPrivTxRes.statusCode).toBe(201);
    const memberPrivTxId = (
      memberPrivTxRes.json() as { transaction: { id: string } }
    ).transaction.id;

    // Owner CANNOT see Member's private transaction in GET /api/v1/transactions
    const ownerListRes = await app.inject({
      method: "GET",
      url: "/api/v1/transactions",
      headers: { cookie: toCookieHeader(owner.jar), ...wsHeader },
    });
    expect(ownerListRes.statusCode).toBe(200);
    expect(
      (
        ownerListRes.json() as { transactions: Array<{ id: string }> }
      ).transactions.map((t) => t.id),
    ).not.toContain(memberPrivTxId);

    // Owner CANNOT PATCH, split, or void Member's private transaction (404 under RLS)
    const ownerPatchPriv = await apiPatch(
      owner,
      `/api/v1/transactions/${memberPrivTxId}`,
      { revision: "1", payee: "Snoop" },
      undefined,
      wsHeader,
    );
    expect(ownerPatchPriv.statusCode).toBe(404);

    const ownerSplitPriv = await apiPost(
      owner,
      `/api/v1/transactions/${memberPrivTxId}/split`,
      {
        revision: "1",
        parts: [{ categoryId: sharedCatId, amountMinor: "-250" }],
      },
      undefined,
      wsHeader,
    );
    expect(ownerSplitPriv.statusCode).toBe(404);

    const ownerVoidPriv = await apiPost(
      owner,
      `/api/v1/transactions/${memberPrivTxId}/void`,
      { revision: "1" },
      undefined,
      wsHeader,
    );
    expect(ownerVoidPriv.statusCode).toBe(404);

    // Owner posts a shared transaction so Viewer can read it
    const sharedTxRes = await apiPost(
      owner,
      "/api/v1/transactions",
      {
        accountId: sharedAccId,
        bookedOn: "2025-01-03",
        amountMinor: "-500",
        payee: "Utility",
        title: "Power bill",
        categoryId: sharedCatId,
      },
      undefined,
      wsHeader,
    );
    expect(sharedTxRes.statusCode).toBe(201);
    const sharedTxId = (
      sharedTxRes.json() as { transaction: { id: string } }
    ).transaction.id;

    // Viewer CAN read shared transactions and categories (200), never private ones
    const viewerListRes = await app.inject({
      method: "GET",
      url: "/api/v1/transactions",
      headers: { cookie: toCookieHeader(viewer.jar), ...wsHeader },
    });
    expect(viewerListRes.statusCode).toBe(200);
    const viewerTxIds = (
      viewerListRes.json() as { transactions: Array<{ id: string }> }
    ).transactions.map((t) => t.id);
    expect(viewerTxIds).toContain(sharedTxId);
    expect(viewerTxIds).not.toContain(memberPrivTxId);

    const viewerCatsRes = await app.inject({
      method: "GET",
      url: "/api/v1/categories",
      headers: { cookie: toCookieHeader(viewer.jar), ...wsHeader },
    });
    expect(viewerCatsRes.statusCode).toBe(200);

    // Viewer is BLOCKED (403) from all category/transaction writes
    const viewerCreateCat = await apiPost(
      viewer,
      "/api/v1/categories",
      { name: "Blocked", kind: "expense" },
      undefined,
      wsHeader,
    );
    expect(viewerCreateCat.statusCode).toBe(403);

    const viewerCreateTx = await apiPost(
      viewer,
      "/api/v1/transactions",
      {
        accountId: sharedAccId,
        bookedOn: "2025-01-03",
        amountMinor: "-10",
      },
      undefined,
      wsHeader,
    );
    expect(viewerCreateTx.statusCode).toBe(403);

    const viewerPatchTx = await apiPatch(
      viewer,
      `/api/v1/transactions/${sharedTxId}`,
      { revision: "1", payee: "Blocked" },
      undefined,
      wsHeader,
    );
    expect(viewerPatchTx.statusCode).toBe(403);

    const viewerSplitTx = await apiPost(
      viewer,
      `/api/v1/transactions/${sharedTxId}/split`,
      {
        revision: "1",
        parts: [{ categoryId: sharedCatId, amountMinor: "-500" }],
      },
      undefined,
      wsHeader,
    );
    expect(viewerSplitTx.statusCode).toBe(403);

    const viewerVoidTx = await apiPost(
      viewer,
      `/api/v1/transactions/${sharedTxId}/void`,
      { revision: "1" },
      undefined,
      wsHeader,
    );
    expect(viewerVoidTx.statusCode).toBe(403);
  });

  it("runs external FX strictly outside write transactions/locks, durably persists market_gaps on 422 MissingFixError, and avoids external FX on idempotency replay", async () => {
    const owner = await signUpUser("FX Isolation Owner");

    const usdAccRes = await apiPost(owner, "/api/v1/accounts", {
      name: "FX Isolation USD",
      kind: "checking",
      currency: "USD",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });
    expect(usdAccRes.statusCode).toBe(201);
    const usdAccId = (usdAccRes.json() as { account: { id: string } }).account.id;

    let fxHttpCalls = 0;
    let accountWasUnlockedDuringFx = false;
    let appAdvisoryLocksDuringFx = -1;

    const inspectingNbp = new NbpTableAProvider({
      httpGet: async (url) => {
        fxHttpCalls += 1;

        // Prove NO row lock is held on public.accounts and NO advisory lock is held by tresorium_app during external HTTP
        const lockProbeClient = await adminPool.connect();
        try {
          await lockProbeClient.query("BEGIN");
          const lockedRow = await lockProbeClient.query<{ id: string }>(
            "SELECT id FROM public.accounts WHERE id = $1::uuid FOR UPDATE NOWAIT",
            [usdAccId],
          );
          accountWasUnlockedDuringFx = lockedRow.rows.length === 1;

          const advRes = await lockProbeClient.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM pg_catalog.pg_locks l
             JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
             WHERE l.locktype = 'advisory'
               AND a.usename <> current_user`,
          );
          appAdvisoryLocksDuringFx = Number(advRes.rows[0]?.cnt ?? 0);
          await lockProbeClient.query("ROLLBACK");
        } finally {
          lockProbeClient.release();
        }

        if (url.includes("2025-02-")) {
          // Simulate missing FX date to trigger MissingFixError + durable market_gaps insert
          return { status: 404, text: "404 NotFound - Brak danych" };
        }
        return { status: 200, text: NBP_FIXTURE_USD_41512 };
      },
    });

    const missingEcb = new EcbExrProvider({
      httpGet: async () => ({ status: 404, text: "Not Found" }),
    });

    const fxApp = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      fxOptions: {
        nbpProvider: inspectingNbp,
        ecbProvider: missingEcb,
      },
      authOptions: {
        baseURL: baseUrl,
        trustedOrigins: [baseUrl],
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
      const idemKey = `fx-outside-tx-${crypto.randomUUID()}`;
      const okPayload = {
        accountId: usdAccId,
        bookedOn: "2025-01-03",
        amountMinor: "-100",
        payee: "Foreign Merchant",
        title: "Lock-free FX test",
      };

      const firstRes = await fxApp.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: baseUrl,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": idemKey,
          "content-type": "application/json",
        },
        payload: okPayload,
      });
      expect(firstRes.statusCode).toBe(201);
      expect(fxHttpCalls).toBe(1);
      expect(accountWasUnlockedDuringFx).toBe(true);
      expect(appAdvisoryLocksDuringFx).toBe(0);

      // Replay with the same Idempotency-Key MUST NOT invoke external FX HTTP again
      const replayRes = await fxApp.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: baseUrl,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": idemKey,
          "content-type": "application/json",
        },
        payload: okPayload,
      });
      expect(replayRes.statusCode).toBe(201);
      expect(replayRes.headers["idempotency-replayed"]).toBe("true");
      expect(fxHttpCalls).toBe(1);

      // Missing FX date -> HTTP 422 MISSING_FIX AND durable public.market_gaps row persists!
      const missingRes = await fxApp.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: baseUrl,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": `fx-missing-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          accountId: usdAccId,
          bookedOn: "2025-02-20",
          amountMinor: "-500",
          payee: "Gap Merchant",
        },
      });
      expect(missingRes.statusCode).toBe(422);
      expect((missingRes.json() as { code: string }).code).toBe("MISSING_FIX");

      const gapRes = await adminPool.query<{
        status: string;
        from_currency: string;
        to_currency: string;
        requested_day: string;
        mode: string;
      }>(
        `SELECT status, from_currency, to_currency, requested_day::text AS requested_day, mode
         FROM public.market_gaps
         WHERE from_currency = 'USD'
           AND to_currency = 'PLN'
           AND requested_day = '2025-02-20'::date
           AND mode = 'ledger'`,
      );
      expect(gapRes.rows).toHaveLength(1);
      expect(gapRes.rows[0]?.status).toBe("pending");
    } finally {
      await fxApp.close();
    }
  });

  it("prevents 1:1 foreign-currency corruption on NULL-base PATCH/split, preserves zero-net offsetting splits, rejects archived categories, and allows re-pairing rejected transfer_pairs", async () => {
    const owner = await signUpUser("Edge Cases Owner");
    const ctx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };

    const plnAccRes = await apiPost(owner, "/api/v1/accounts", {
      name: "Edge PLN",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });
    expect(plnAccRes.statusCode).toBe(201);
    const plnAcc = (
      plnAccRes.json() as {
        account: { id: string; scopeId: string; ownerUserId: string };
      }
    ).account;

    const usdAccRes = await apiPost(owner, "/api/v1/accounts", {
      name: "Edge USD",
      kind: "checking",
      currency: "USD",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });
    expect(usdAccRes.statusCode).toBe(201);
    const usdAcc = (
      usdAccRes.json() as {
        account: { id: string; scopeId: string; ownerUserId: string };
      }
    ).account;

    const catARes = await apiPost(owner, "/api/v1/categories", {
      name: "Active A",
      kind: "expense",
      visibility: "shared",
    });
    const catBRes = await apiPost(owner, "/api/v1/categories", {
      name: "Active B",
      kind: "income",
      visibility: "shared",
    });
    const archivedCatRes = await apiPost(owner, "/api/v1/categories", {
      name: "Archived Cat",
      kind: "expense",
      visibility: "shared",
    });
    const privCatRes = await apiPost(owner, "/api/v1/categories", {
      name: "Private Only Cat",
      kind: "expense",
      visibility: "private",
    });
    const catAId = (catARes.json() as { category: { id: string } }).category.id;
    const catBId = (catBRes.json() as { category: { id: string } }).category.id;
    const archivedCatId = (archivedCatRes.json() as { category: { id: string } })
      .category.id;
    const privCatId = (privCatRes.json() as { category: { id: string } })
      .category.id;

    await adminPool.query(
      "UPDATE public.categories SET archived_at = now() WHERE id = $1::uuid",
      [archivedCatId],
    );

    // 1. Seed a legacy foreign-currency USD row with NULL base_amount_minor & base_currency
    const legacyUsdRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.transactions (
         workspace_id, scope_id, owner_user_id, visibility,
         account_id, booked_on, amount_minor, currency,
         base_amount_minor, base_currency, fx_snapshot_id, payee, title
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2025-01-03', -100, 'USD', NULL, NULL, NULL, 'Legacy USD', 'Missing FX')
       RETURNING id`,
      [owner.workspaceId, usdAcc.scopeId, usdAcc.ownerUserId, usdAcc.id],
    );
    const legacyUsdId = legacyUsdRes.rows[0]!.id;

    // 1a. split() on NULL-base foreign-currency row MUST reject with 422 MISSING_BASE_FX (never 1:1!)
    const splitLegacyRes = await apiPost(
      owner,
      `/api/v1/transactions/${legacyUsdId}/split`,
      {
        revision: "1",
        parts: [
          { categoryId: catAId, amountMinor: "-50" },
          { categoryId: catBId, amountMinor: "-50" },
        ],
      },
    );
    expect(splitLegacyRes.statusCode).toBe(422);
    expect((splitLegacyRes.json() as { code: string }).code).toBe(
      "MISSING_BASE_FX",
    );

    // 1b. Metadata-only PATCH on NULL-base foreign-currency row resolves FX (4.1512 -> -415 PLN, NOT -100 PLN!)
    const patchLegacyRes = await apiPatch(
      owner,
      `/api/v1/transactions/${legacyUsdId}`,
      {
        revision: "1",
        payee: "Repaired Legacy USD",
      },
    );
    expect(patchLegacyRes.statusCode).toBe(200);
    const repairedTx = (
      patchLegacyRes.json() as {
        transaction: {
          payee: string;
          amountMinor: string;
          baseAmountMinor: string;
          baseCurrency: string;
          fxSnapshotId: string | null;
          revision: string;
        };
      }
    ).transaction;
    expect(repairedTx.payee).toBe("Repaired Legacy USD");
    expect(repairedTx.amountMinor).toBe("-100");
    expect(repairedTx.baseAmountMinor).toBe("-415");
    expect(repairedTx.baseCurrency).toBe("PLN");
    expect(repairedTx.fxSnapshotId).toBeTruthy();

    // 2. Zero-net (0n) offsetting splits [-5000n, +5000n] in BOTH same-currency (PLN) AND foreign-currency (USD)
    const zeroPlnRes = await apiPost(owner, "/api/v1/transactions", {
      accountId: plnAcc.id,
      bookedOn: "2025-01-03",
      amountMinor: "0",
      payee: "Offsetting PLN",
      splits: [
        { categoryId: catAId, amountMinor: "-5000" },
        { categoryId: catBId, amountMinor: "5000" },
      ],
    });
    expect(zeroPlnRes.statusCode).toBe(201);
    const zeroPlnTx = (
      zeroPlnRes.json() as {
        transaction: {
          splits: Array<{ amountMinor: string; baseAmountMinor: string }>;
        };
      }
    ).transaction;
    expect(zeroPlnTx.splits.map((s) => s.amountMinor)).toEqual([
      "-5000",
      "5000",
    ]);
    expect(zeroPlnTx.splits.map((s) => s.baseAmountMinor)).toEqual([
      "-5000",
      "5000",
    ]);

    const zeroUsdRes = await apiPost(owner, "/api/v1/transactions", {
      accountId: usdAcc.id,
      bookedOn: "2025-01-03",
      amountMinor: "0",
      payee: "Offsetting USD",
      splits: [
        { categoryId: catAId, amountMinor: "-5000" },
        { categoryId: catBId, amountMinor: "5000" },
      ],
    });
    expect(zeroUsdRes.statusCode).toBe(201);
    const zeroUsdTx = (
      zeroUsdRes.json() as {
        transaction: {
          id: string;
          revision: string;
          splits: Array<{ amountMinor: string; baseAmountMinor: string }>;
        };
      }
    ).transaction;
    expect(zeroUsdTx.splits.map((s) => s.amountMinor)).toEqual([
      "-5000",
      "5000",
    ]);
    expect(zeroUsdTx.splits.map((s) => s.baseAmountMinor)).toEqual([
      "-20756",
      "20756",
    ]);

    // 3. split() rejects archived categories (422 CATEGORY_ARCHIVED) & cross-scope categories (422 INVALID_CATEGORY)
    const archivedSplitRes = await apiPost(
      owner,
      `/api/v1/transactions/${zeroUsdTx.id}/split`,
      {
        revision: zeroUsdTx.revision,
        parts: [
          { categoryId: archivedCatId, amountMinor: "-5000" },
          { categoryId: catBId, amountMinor: "5000" },
        ],
      },
    );
    expect(archivedSplitRes.statusCode).toBe(422);
    expect((archivedSplitRes.json() as { code: string }).code).toBe(
      "CATEGORY_ARCHIVED",
    );

    const crossScopeSplitRes = await apiPost(
      owner,
      `/api/v1/transactions/${zeroUsdTx.id}/split`,
      {
        revision: zeroUsdTx.revision,
        parts: [
          { categoryId: privCatId, amountMinor: "-5000" },
          { categoryId: catBId, amountMinor: "5000" },
        ],
      },
    );
    expect(crossScopeSplitRes.statusCode).toBe(422);
    expect((crossScopeSplitRes.json() as { code: string }).code).toBe(
      "INVALID_CATEGORY",
    );

    // 4. transfer_pairs partial unique indexes allow re-pairing after 'rejected' while rejecting duplicate active pairs
    const txLeftRes = await apiPost(owner, "/api/v1/transactions", {
      accountId: plnAcc.id,
      bookedOn: "2025-01-03",
      amountMinor: "-2000",
      payee: "Transfer out",
    });
    const txRightRes = await apiPost(owner, "/api/v1/transactions", {
      accountId: plnAcc.id,
      bookedOn: "2025-01-03",
      amountMinor: "2000",
      payee: "Transfer in",
    });
    const txAltRightRes = await apiPost(owner, "/api/v1/transactions", {
      accountId: plnAcc.id,
      bookedOn: "2025-01-03",
      amountMinor: "2000",
      payee: "Transfer in 2",
    });
    const txLeftId = (txLeftRes.json() as { transaction: { id: string } })
      .transaction.id;
    const txRightId = (txRightRes.json() as { transaction: { id: string } })
      .transaction.id;
    const txAltRightId = (
      txAltRightRes.json() as { transaction: { id: string } }
    ).transaction.id;

    await withScope(
      ctx,
      async (tx) => {
        // Insert a rejected proposal first
        await tx.client.query(
          `INSERT INTO public.transfer_pairs (
             workspace_id, scope_id, owner_user_id, visibility,
             left_transaction_id, right_transaction_id, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'rejected')`,
          [owner.workspaceId, plnAcc.scopeId, plnAcc.ownerUserId, txLeftId, txRightId],
        );

        // Re-pairing the same left/right transactions as 'confirmed' MUST succeed
        await tx.client.query(
          `INSERT INTO public.transfer_pairs (
             workspace_id, scope_id, owner_user_id, visibility,
             left_transaction_id, right_transaction_id, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'confirmed')`,
          [owner.workspaceId, plnAcc.scopeId, plnAcc.ownerUserId, txLeftId, txRightId],
        );
      },
      { pool: appPool },
    );

    // Duplicate active ('proposed'/'confirmed') pair on txLeftId MUST fail with 23505
    await expect(
      withScope(
        ctx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transfer_pairs (
               workspace_id, scope_id, owner_user_id, visibility,
               left_transaction_id, right_transaction_id, status
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'proposed')`,
            [
              owner.workspaceId,
              plnAcc.scopeId,
              plnAcc.ownerUserId,
              txLeftId,
              txAltRightId,
            ],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });
});
