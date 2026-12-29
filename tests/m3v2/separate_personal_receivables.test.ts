import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import { EXPORTABLE_TABLES, exportAll } from "../../apps/api/src/export.js";
import { computeForecast } from "../../apps/api/src/forecast.js";
import { getProjectStatus } from "../../apps/api/src/projects.js";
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
  applyPersonalLoanAdjustmentsToLines,
  balance,
  type Claim,
  type ClaimBalance,
  computePersonalExpensePerspectives,
  type Ctx,
  evaluateBudgets,
  getPersonalSettlements,
  MODULE_CATALOG,
  type Period,
  post,
  type Quote,
  RELEASED_MODULES,
  report,
  split,
  splitPersonalExpense,
  typicalSpend,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import {
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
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

async function collectZipBytes(
  stream: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function identityPlnQuote(day: string): Quote {
  return {
    instrument: "PLN/PLN",
    currency: "PLN",
    value: { n: 1n, d: 1n },
    at: `${day}T12:00:00.000Z`,
    source: "identity",
    basis: "fixing",
  };
}

describe("M3v2-23 · Separate personal receivables (own share, expense reimbursement, private loans)", () => {
  const ORIGIN = "http://localhost:3523";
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
    expect(appliedVersions).toContain(44);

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
    jar: CookieJar;
    csrfToken: string;
    workspaceId: string;
    privateScopeId: string;
    ctx: Ctx;
  }> {
    const email = `ploan-${label}-${crypto.randomBytes(4).toString("hex")}@example.test`;
    const password = "StrongPassword!2026#PersonalLoans";
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "user-agent": `TresoriumPersonalLoansTest/${label}`,
      },
      payload: { email, password, name: `PersonalLoans User ${label}` },
    });
    expect(signUpRes.statusCode, signUpRes.body).toBe(200);
    jar.absorb(extractSetCookies(signUpRes.headers));
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: jar.header() },
    });
    expect(csrfRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(csrfRes.headers));
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: jar.header() },
    });
    expect(prefsRes.statusCode).toBe(200);
    const workspaceId = (prefsRes.json() as { workspaceId: string }).workspaceId;

    const scopeRes = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.scopes
       WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid`,
      [workspaceId, userId],
    );
    const privateScopeId = scopeRes.rows[0]!.id;

    return {
      userId,
      email,
      jar,
      csrfToken,
      workspaceId,
      privateScopeId,
      ctx: {
        workspace_id: workspaceId,
        user_id: userId,
        role: "owner",
      },
    };
  }

  function mutatingHeaders(
    user: { jar: CookieJar; csrfToken: string; workspaceId: string },
    idemKey = `idem-${crypto.randomUUID()}`,
  ): Record<string, string> {
    return {
      origin: ORIGIN,
      cookie: user.jar.header(),
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": user.workspaceId,
      "idempotency-key": idemKey,
    };
  }

  it("computes deterministic split math (dinner -30000n for 3 -> [-30000n, 10000n, 20000n], cautious 30000n, 1:1:1 over 10001n sums to 10001n) and releases personal_loans opt-in", () => {
    expect(RELEASED_MODULES.has("personal_loans")).toBe(true);
    expect(MODULE_CATALOG.personal_loans.defaultEnabled).toBe(false);

    // Dinner -30000n for 3 people (me + Ala + Ola)
    const dinnerSplit = splitPersonalExpense({
      totalMinor: 30000n,
      mode: "equal",
      participants: [
        { id: "__self__", isOwn: true },
        { id: "ala" },
        { id: "ola" },
      ],
    });
    expect(dinnerSplit.ownMinor).toBe(10000n);
    expect(dinnerSplit.receivableMinor).toBe(20000n);
    expect(dinnerSplit.shares.map((s) => s.minor)).toEqual([
      10000n,
      10000n,
      10000n,
    ]);

    const dinnerPersp = computePersonalExpensePerspectives({
      cashflowMinor: -30000n,
      claims: [
        { kind: "expense", principalMinor: 10000n, ownMinor: 10000n },
        { kind: "expense", principalMinor: 10000n, ownMinor: 0n },
      ],
    });
    const cashflow = dinnerPersp.cashflowMinor;
    const own = dinnerPersp.ownStandardMinor;
    const receivable = dinnerPersp.receivableMinor;
    expect([cashflow, own, receivable]).toEqual([-30000n, 10000n, 20000n]);
    expect(dinnerPersp.ownCautiousMinor).toBe(30000n);

    // Percentage / weight 1:1:1 over 10001n distributes exact 10001n (zero lost groszy)
    const oddSplit = splitPersonalExpense({
      totalMinor: 10001n,
      mode: "percentage",
      participants: [
        { id: "__self__", isOwn: true, weight: 1n },
        { id: "p1", weight: 1n },
        { id: "p2", weight: 1n },
      ],
    });
    expect(oddSplit.shares.map((s) => s.minor)).toEqual([3334n, 3334n, 3333n]);
    const oddSum = oddSplit.shares.reduce((acc, s) => acc + s.minor, 0n);
    expect(oddSum).toBe(10001n);
    expect(oddSplit.ownMinor + oddSplit.receivableMinor).toBe(10001n);

    // Private loans 50000n (lent & borrowed) -> income 0n, consumption 0n
    const lentPersp = computePersonalExpensePerspectives({
      cashflowMinor: -50000n,
      claims: [{ kind: "lent", principalMinor: 50000n, ownMinor: 0n }],
    });
    expect(lentPersp.cashflowMinor).toBe(-50000n);
    expect(lentPersp.ownStandardMinor).toBe(0n);
    expect(lentPersp.ownCautiousMinor).toBe(0n);
    expect(lentPersp.receivableMinor).toBe(50000n);
    expect(lentPersp.incomeMinor).toBe(0n);

    const borrowedPersp = computePersonalExpensePerspectives({
      cashflowMinor: 50000n,
      claims: [{ kind: "borrowed", principalMinor: 50000n, ownMinor: 0n }],
    });
    expect(borrowedPersp.cashflowMinor).toBe(50000n);
    expect(borrowedPersp.ownStandardMinor).toBe(0n);
    expect(borrowedPersp.ownCautiousMinor).toBe(0n);
    expect(borrowedPersp.payableMinor).toBe(50000n);
    expect(borrowedPersp.incomeMinor).toBe(0n);

    // Exact type shape verification for Claim & ClaimBalance
    const sampleClaim: Claim = {
      id: crypto.randomUUID(),
      personId: crypto.randomUUID(),
      kind: "expense",
      principal: { minor: 20000n, currency: "PLN" },
      due: "2026-07-01",
    };
    const sampleBalance: ClaimBalance = {
      id: sampleClaim.id,
      open: { minor: 20000n, currency: "PLN" },
      recoverable: { minor: 20000n, currency: "PLN" },
    };
    expect(sampleBalance.open.minor).toBe(20000n);
  });

  it("enforces full end-to-end flows: pseudonyms without account, foreign -> 404, over-allocation -> 409, sign check -> 422, perspectives across analytics/budgets/projects/forecast even after disabling, rollback/void protection, export/restore, and OpenAPI/i18n parity", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    try {
      const userA = await signUpUser(app, "alice");
      const userB = await signUpUser(app, "bob");

      // 1. Strictly opt-in: GET /api/v1/personal-loans blocked (403 MODULE_DISABLED) before opt-in
      const disabledRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-loans",
        headers: {
          cookie: userA.jar.header(),
          "x-workspace-id": userA.workspaceId,
        },
      });
      expect(disabledRes.statusCode).toBe(403);
      expect((disabledRes.json() as { code: string }).code).toBe(
        "MODULE_DISABLED",
      );

      // Enable personal_loans, budgets, projects, subscriptions_cards for userA and personal_loans for userB
      const enableA = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(userA),
        payload: {
          enabledModules: [
            "personal_loans",
            "budgets",
            "projects",
            "subscriptions_cards",
          ],
        },
      });
      expect(enableA.statusCode, enableA.body).toBe(200);

      const enableB = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(userB),
        payload: { enabledModules: ["personal_loans"] },
      });
      expect(enableB.statusCode, enableB.body).toBe(200);

      // 2. Local pseudonym without user account works; automated contact fields rejected with 422
      const badContactRes = await app.inject({
        method: "POST",
        url: "/api/v1/local-parties",
        headers: mutatingHeaders(userA),
        payload: {
          alias: "Marek",
          email: "marek@example.com",
        },
      });
      expect(badContactRes.statusCode).toBe(422);

      const partyAlaRes = await app.inject({
        method: "POST",
        url: "/api/v1/local-parties",
        headers: mutatingHeaders(userA),
        payload: {
          visibility: "private",
          alias: "Ala ze studiów",
          note: "Wspólne obiady",
        },
      });
      expect(partyAlaRes.statusCode, partyAlaRes.body).toBe(201);
      const partyAla = (partyAlaRes.json() as { party: { id: string; alias: string } }).party;
      expect(partyAla.alias).toBe("Ala ze studiów");

      // UserB creates their own private pseudonym & account/tx -> foreign to UserA!
      const foreignPartyRes = await app.inject({
        method: "POST",
        url: "/api/v1/local-parties",
        headers: mutatingHeaders(userB),
        payload: { visibility: "private", alias: "Tajny Znajomy B" },
      });
      expect(foreignPartyRes.statusCode).toBe(201);
      const foreignPartyId = (
        foreignPartyRes.json() as { party: { id: string } }
      ).party.id;

      // Seed accounts, category, budget, and transactions for userA
      const seedA = await withScope(
        userA.ctx,
        async (tx) => {
          const accRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Main PLN', 'checking', 'PLN', 500000, '2026-01-01')
             RETURNING id`,
            [userA.workspaceId, userA.privateScopeId, userA.userId],
          );
          const accountId = accRes.rows[0]!.id;

          const diningCatRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Dining', 'expense')
             RETURNING id`,
            [userA.workspaceId, userA.privateScopeId, userA.userId],
          );
          const diningCatId = diningCatRes.rows[0]!.id;

          const otherCatRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Other', 'expense')
             RETURNING id`,
            [userA.workspaceId, userA.privateScopeId, userA.userId],
          );
          const otherCatId = otherCatRes.rows[0]!.id;

          // Monthly Dining budget of 50000n (500 PLN)
          const budgetRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.budgets (
               workspace_id, scope_id, owner_user_id, visibility,
               name, period_kind, limit_minor, rollover, starts_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Dining Monthly', 'monthly', 50000, false, '2026-06-01')
             RETURNING id`,
            [userA.workspaceId, userA.privateScopeId, userA.userId],
          );
          const budgetId = budgetRes.rows[0]!.id;
          await tx.client.query(
            `INSERT INTO public.budget_categories (
               workspace_id, scope_id, owner_user_id, visibility, budget_id, category_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid)`,
            [
              userA.workspaceId,
              userA.privateScopeId,
              userA.userId,
              budgetId,
              diningCatId,
            ],
          );

          // Dinner -30000n for 3 people on 2026-06-10
          const dinnerTxId = await post(
            tx,
            accountId,
            {
              booked: "2026-06-10",
              occurred: "2026-06-10",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "Trattoria",
              title: "Kolacja za 3 osoby",
              sourceId: null,
            },
            identityPlnQuote("2026-06-10"),
            { categoryId: diningCatId },
          );

          // Odd split tx -10001n on 2026-06-11
          const oddTxId = await post(
            tx,
            accountId,
            {
              booked: "2026-06-11",
              occurred: "2026-06-11",
              amount: { minor: -10001n, currency: "PLN" },
              payee: "Taxi Group",
              title: "Przejazd 1:1:1",
              sourceId: null,
            },
            identityPlnQuote("2026-06-11"),
            { categoryId: otherCatId },
          );

          // Private loan lent -50000n on 2026-06-12 (even with Dining category — must STILL be 0 consumption!)
          const lentTxId = await post(
            tx,
            accountId,
            {
              booked: "2026-06-12",
              occurred: "2026-06-12",
              amount: { minor: -50000n, currency: "PLN" },
              payee: "Kamil",
              title: "Pożyczka dla Kamila",
              sourceId: null,
            },
            identityPlnQuote("2026-06-12"),
            { categoryId: diningCatId },
          );

          // Private loan borrowed +50000n on 2026-06-13 (must NEVER count as income!)
          const borrowedTxId = await post(
            tx,
            accountId,
            {
              booked: "2026-06-13",
              occurred: "2026-06-13",
              amount: { minor: 50000n, currency: "PLN" },
              payee: "Marek",
              title: "Pożyczka od Marka",
              sourceId: null,
            },
            identityPlnQuote("2026-06-13"),
          );

          // Trailing 3-month baseline transactions (March, April, May 2026) for forecast test:
          // Regular monthly food 10000n each month + a huge 90000n private loan lent in May + 30000n shared dinner (20000n receivable) in April
          await post(
            tx,
            accountId,
            {
              booked: "2026-03-15",
              occurred: "2026-03-15",
              amount: { minor: -10000n, currency: "PLN" },
              payee: "Groceries Mar",
              title: "Regular",
              sourceId: null,
            },
            identityPlnQuote("2026-03-15"),
            { categoryId: otherCatId },
          );
          const aprSharedTxId = await post(
            tx,
            accountId,
            {
              booked: "2026-04-15",
              occurred: "2026-04-15",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "Shared Apr",
              title: "Dinner Apr",
              sourceId: null,
            },
            identityPlnQuote("2026-04-15"),
            { categoryId: otherCatId },
          );
          await post(
            tx,
            accountId,
            {
              booked: "2026-05-15",
              occurred: "2026-05-15",
              amount: { minor: -10000n, currency: "PLN" },
              payee: "Groceries May",
              title: "Regular",
              sourceId: null,
            },
            identityPlnQuote("2026-05-15"),
            { categoryId: otherCatId },
          );
          const mayLentTxId = await post(
            tx,
            accountId,
            {
              booked: "2026-05-20",
              occurred: "2026-05-20",
              amount: { minor: -90000n, currency: "PLN" },
              payee: "Loan May",
              title: "Private Loan",
              sourceId: null,
            },
            identityPlnQuote("2026-05-20"),
            { categoryId: otherCatId },
          );

          // Split transaction for split-level personal loan verification (-12000n = -8000n + -4000n)
          const splitParentTxId = await post(
            tx,
            accountId,
            {
              booked: "2026-06-14",
              occurred: "2026-06-14",
              amount: { minor: -12000n, currency: "PLN" },
              payee: "Supermarket",
              title: "Own + shared part",
              sourceId: null,
            },
            identityPlnQuote("2026-06-14"),
          );
          await split(tx, splitParentTxId, [
            { category: diningCatId, minor: -8000n, note: "Shared groceries" },
            { category: otherCatId, minor: -4000n, note: "Own household" },
          ]);
          const spRows = await tx.client.query<{ id: string; amount_minor: string }>(
            `SELECT id, amount_minor::text AS amount_minor
             FROM public.splits
             WHERE transaction_id = $1::uuid
             ORDER BY position ASC`,
            [splitParentTxId],
          );

          return {
            accountId,
            diningCatId,
            otherCatId,
            budgetId,
            dinnerTxId,
            oddTxId,
            lentTxId,
            borrowedTxId,
            aprSharedTxId,
            mayLentTxId,
            splitParentTxId,
            sharedSplitId: spRows.rows[0]!.id,
          };
        },
        { pool: appPool },
      );

      // 3. Foreign party -> 404; foreign transaction -> 404
      const foreignPartyLoanRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "lent",
          partyId: foreignPartyId,
          principalMinor: "5000",
          currency: "PLN",
          occurredOn: "2026-06-15",
        },
      });
      expect(foreignPartyLoanRes.statusCode).toBe(404);

      const foreignTxLoanRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userB),
        payload: {
          kind: "lent",
          partyId: foreignPartyId,
          principalMinor: "5000",
          transactionId: seedA.dinnerTxId,
        },
      });
      expect(foreignTxLoanRes.statusCode).toBe(404);

      // 4. Sign mismatch -> 422
      const wrongSignBorrowedRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "borrowed",
          partyId: partyAla.id,
          principalMinor: "10000",
          transactionId: seedA.dinnerTxId, // outflow -30000n cannot be borrowed!
        },
      });
      expect(wrongSignBorrowedRes.statusCode).toBe(422);
      expect((wrongSignBorrowedRes.json() as { code: string }).code).toBe(
        "PERSONAL_LOAN_SIGN_MISMATCH",
      );

      const wrongSignLentRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "lent",
          partyId: partyAla.id,
          principalMinor: "10000",
          transactionId: seedA.borrowedTxId, // inflow +50000n cannot be lent!
        },
      });
      expect(wrongSignLentRes.statusCode).toBe(422);
      expect((wrongSignLentRes.json() as { code: string }).code).toBe(
        "PERSONAL_LOAN_SIGN_MISMATCH",
      );

      // 5. Create shared dinner -30000n for 3 people (me + Ala + inline Ola) in ONE atomic call!
      const dinnerCreateRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "expense",
          transactionId: seedA.dinnerTxId,
          splitMode: "equal",
          includeOwnShare: true,
          dueOn: "2026-06-30",
          participants: [
            { partyId: partyAla.id },
            { partyAlias: "Ola z pracy" },
          ],
        },
      });
      expect(dinnerCreateRes.statusCode, dinnerCreateRes.body).toBe(201);
      const dinnerCreated = dinnerCreateRes.json() as {
        claims: Array<{
          id: string;
          partyAlias: string;
          principalMinor: string;
          ownMinor: string;
        }>;
        perspective: {
          cashflowMinor: string;
          ownStandardMinor: string;
          ownCautiousMinor: string;
          receivableMinor: string;
        };
      };
      expect(dinnerCreated.claims).toHaveLength(2);
      expect(
        dinnerCreated.claims.reduce(
          (sum, c) => sum + BigInt(c.principalMinor),
          0n,
        ),
      ).toBe(20000n);
      expect(
        dinnerCreated.claims.reduce((sum, c) => sum + BigInt(c.ownMinor), 0n),
      ).toBe(10000n);
      expect([
        BigInt(dinnerCreated.perspective.cashflowMinor),
        BigInt(dinnerCreated.perspective.ownStandardMinor),
        BigInt(dinnerCreated.perspective.receivableMinor),
      ]).toEqual([-30000n, 10000n, 20000n]);
      expect(BigInt(dinnerCreated.perspective.ownCautiousMinor)).toBe(30000n);

      // 6. Over-allocation on dinnerTxId (+1n beyond 30000n) -> 409 PERSONAL_LOAN_OVER_ALLOCATION
      const overAllocRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "expense",
          partyAlias: "Trzeci znajomy",
          principalMinor: "1",
          transactionId: seedA.dinnerTxId,
        },
      });
      expect(overAllocRes.statusCode).toBe(409);
      expect((overAllocRes.json() as { code: string }).code).toBe(
        "PERSONAL_LOAN_OVER_ALLOCATION",
      );

      // 7. 1:1:1 percentage split over -10001n on oddTxId distributes exact 10001n!
      const oddSplitRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "expense",
          transactionId: seedA.oddTxId,
          splitMode: "percentage",
          includeOwnShare: true,
          ownWeight: "1",
          participants: [
            { partyId: partyAla.id, weight: "1" },
            { partyAlias: "Ola z pracy", weight: "1" },
          ],
        },
      });
      expect(oddSplitRes.statusCode, oddSplitRes.body).toBe(201);
      const oddBody = oddSplitRes.json() as {
        claims: Array<{ principalMinor: string; ownMinor: string }>;
      };
      const oddTotalAllocated = oddBody.claims.reduce(
        (sum, c) => sum + BigInt(c.principalMinor) + BigInt(c.ownMinor),
        0n,
      );
      expect(oddTotalAllocated).toBe(10001n);
      expect(oddBody.claims.map((c) => BigInt(c.principalMinor))).toEqual([
        3334n,
        3333n,
      ]);
      expect(oddBody.claims[0]!.ownMinor).toBe("3334");

      // 8. Record lent 50000n & borrowed 50000n
      const lentRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "lent",
          partyAlias: "Kamil",
          principalMinor: "50000",
          transactionId: seedA.lentTxId,
          dueOn: "2026-09-01",
        },
      });
      expect(lentRes.statusCode, lentRes.body).toBe(201);

      const borrowedRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "borrowed",
          partyAlias: "Marek",
          principalMinor: "50000",
          transactionId: seedA.borrowedTxId,
          dueOn: "2026-10-01",
        },
      });
      expect(borrowedRes.statusCode, borrowedRes.body).toBe(201);

      // Also attach April shared dinner (20000n receivable) and May lent loan (90000n) for forecast baseline test
      const aprRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "expense",
          transactionId: seedA.aprSharedTxId,
          splitMode: "equal",
          includeOwnShare: true,
          participants: [{ partyId: partyAla.id }, { partyAlias: "Ola z pracy" }],
        },
      });
      expect(aprRes.statusCode, aprRes.body).toBe(201);

      const mayLentRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "lent",
          partyAlias: "Kamil",
          principalMinor: "90000",
          transactionId: seedA.mayLentTxId,
        },
      });
      expect(mayLentRes.statusCode, mayLentRes.body).toBe(201);

      // Split-level personal loan on sharedSplitId (-8000n split: 4000n own + 4000n Ala)
      const splitLoanRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "expense",
          transactionId: seedA.splitParentTxId,
          splitId: seedA.sharedSplitId,
          partyId: partyAla.id,
          principalMinor: "4000",
          ownMinor: "4000",
        },
      });
      expect(splitLoanRes.statusCode, splitLoanRes.body).toBe(201);

      // 9. Verify GET /api/v1/personal-loans (standard & cautious) + getPersonalSettlements()
      const listStdRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-loans?view=mine&asOf=2026-06-15&cautious=false",
        headers: {
          cookie: userA.jar.header(),
          "x-workspace-id": userA.workspaceId,
        },
      });
      expect(listStdRes.statusCode, listStdRes.body).toBe(200);
      const listStd = listStdRes.json() as {
        cautious: boolean;
        perspectives: Array<{
          transactionId: string;
          cashflowMinor: string;
          ownMinor: string;
          ownStandardMinor: string;
          ownCautiousMinor: string;
          receivableMinor: string;
        }>;
      };
      expect(listStd.cautious).toBe(false);
      const dinnerViewStd = listStd.perspectives.find(
        (p) => p.transactionId === seedA.dinnerTxId,
      )!;
      expect([
        BigInt(dinnerViewStd.cashflowMinor),
        BigInt(dinnerViewStd.ownMinor),
        BigInt(dinnerViewStd.receivableMinor),
      ]).toEqual([-30000n, 10000n, 20000n]);

      const listCautiousRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-loans?view=mine&asOf=2026-06-15&cautious=true",
        headers: {
          cookie: userA.jar.header(),
          "x-workspace-id": userA.workspaceId,
        },
      });
      expect(listCautiousRes.statusCode).toBe(200);
      const listCautious = listCautiousRes.json() as typeof listStd;
      expect(listCautious.cautious).toBe(true);
      const dinnerViewCautious = listCautious.perspectives.find(
        (p) => p.transactionId === seedA.dinnerTxId,
      )!;
      expect(BigInt(dinnerViewCautious.ownMinor)).toBe(30000n);

      // Direct core getPersonalSettlements(tx, view, asOf)
      const settlementsReport = await withScope(
        userA.ctx,
        (tx) => getPersonalSettlements(tx, "mine", "2026-06-15"),
        { pool: appPool },
      );
      expect(settlementsReport.complete).toBe(true);
      expect(settlementsReport.value).not.toBeNull();
      expect(settlementsReport.value!.length).toBeGreaterThanOrEqual(8);

      // 10. Verify Analytics, Budgets, Account Balance, and Forecast perspectives!
      const JunePeriod: Period = { from: "2026-06-01", to: "2026-07-01" };
      const analyticsBeforeDisable = await withScope(
        userA.ctx,
        async (tx) => {
          const bal = await balance(tx, seedA.accountId, "2026-06-15");
          const repStd = await report(tx, "mine", JunePeriod.from, JunePeriod.to);
          const repCautious = await report(
            tx,
            "mine",
            JunePeriod.from,
            JunePeriod.to,
            { cautious: true },
          );
          const typStd = await typicalSpend(tx, "mine", JunePeriod, true);
          const budgetsStd = await evaluateBudgets(tx, "mine", "2026-06-15");
          const budgetsCautious = await evaluateBudgets(
            tx,
            "mine",
            "2026-06-15",
            { cautious: true },
          );
          const fc = await computeForecast(tx, {
            months: 3,
            view: "mine",
            asOf: "2026-06-15",
          });
          return {
            bal,
            repStd,
            repCautious,
            typStd,
            budgetsStd,
            budgetsCautious,
            fc,
          };
        },
        { pool: appPool },
      );

      // Bank balance keeps FULL raw cashflow:
      // 500000 - 10000(Mar) - 30000(Apr) - 10000(May) - 90000(May lent)
      // - 30000(dinner) - 10001(odd) - 50000(lent) + 50000(borrowed) - 12000(split) = 307999n
      expect(analyticsBeforeDisable.bal.minor).toBe(307999n);

      // June standard report:
      // income = 0n (borrowed +50000n is NOT income!)
      // expense = 10000n (dinner own) + 3334n (odd own) + 0n (lent 50000n!) + 8000n (split: 4000n shared own + 4000n other) = 21334n
      expect(analyticsBeforeDisable.repStd.income).toBe(0n);
      expect(analyticsBeforeDisable.repStd.expense).toBe(21334n);
      expect(analyticsBeforeDisable.typStd.value).toBe(21334n);

      // June cautious report:
      // income = 0n (borrowed +50000n STILL 0!)
      // expense = 30000n (dinner full) + 10001n (odd full) + 0n (lent 50000n STILL 0!) + 12000n (split full) = 52001n
      expect(analyticsBeforeDisable.repCautious.income).toBe(0n);
      expect(analyticsBeforeDisable.repCautious.expense).toBe(52001n);

      // Dining monthly budget:
      // Standard: 10000n (dinner own) + 0n (lent 50000n in Dining cat!) + 4000n (sharedSplit own) = 14000n
      // Cautious: 30000n (dinner full) + 0n (lent 50000n STILL 0!) + 8000n (sharedSplit full) = 38000n
      const diningBudgetStd = analyticsBeforeDisable.budgetsStd.budgets.find(
        (b) => b.id === seedA.budgetId,
      )!;
      const diningBudgetCaut =
        analyticsBeforeDisable.budgetsCautious.budgets.find(
          (b) => b.id === seedA.budgetId,
        )!;
      expect(diningBudgetStd.spentMinor).toBe(14000n);
      expect(diningBudgetCaut.spentMinor).toBe(38000n);

      // Forecast trailing 3-month variable baseline (Mar 10000n + Apr own 10000n + May 10000n = 30000n / 3 = 10000n/mo!)
      // May 90000n lent loan and Apr 20000n dinner receivable are excluded from monthly variable consumption!
      expect(
        analyticsBeforeDisable.fc.historyBasis.monthlyVariableExpenseMinor,
      ).toBe("10000");

      // 11. Projects integration: expected reimbursements surfaced without double-counting manual expected_refund
      const createProjRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: mutatingHeaders(userA),
        payload: {
          visibility: "private",
          name: "Weekend Trip",
          currency: "PLN",
          budgetMinor: "100000",
        },
      });
      expect(createProjRes.statusCode, createProjRes.body).toBe(201);
      const projectId = (createProjRes.json() as { project: { id: string } })
        .project.id;

      const addPartRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${projectId}/parts`,
        headers: mutatingHeaders(userA),
        payload: {
          partKind: "expense",
          transactionId: seedA.dinnerTxId,
          minor: "30000",
        },
      });
      expect(addPartRes.statusCode, addPartRes.body).toBe(201);

      const projStatusWithLoan = await withScope(
        userA.ctx,
        (tx) => getProjectStatus(tx, projectId, "2026-06-15"),
        { pool: appPool },
      );
      expect(projStatusWithLoan.value?.spent).toBe(30000n);
      expect(projStatusWithLoan.value?.expected).toBe(20000n);
      expect(projStatusWithLoan.value?.estimate).toBe(10000n);

      // Add manual expected_refund of 20000n -> MUST NOT double-count to 40000n!
      const manualExpectedRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${projectId}/parts`,
        headers: mutatingHeaders(userA),
        payload: {
          partKind: "expected_refund",
          label: "Manual expected dinner payback",
          occurredOn: "2026-06-30",
          minor: "20000",
          currency: "PLN",
        },
      });
      expect(manualExpectedRes.statusCode, manualExpectedRes.body).toBe(201);

      const projStatusNoDoubleCount = await withScope(
        userA.ctx,
        (tx) => getProjectStatus(tx, projectId, "2026-06-15"),
        { pool: appPool },
      );
      expect(projStatusNoDoubleCount.value?.expected).toBe(20000n);
      expect(projStatusNoDoubleCount.value?.estimate).toBe(10000n);

      // 12. Disable personal_loans module -> loan principal STILL never becomes income/consumption, AND void/rollback protection stays active!
      const disableLoansRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(userA),
        payload: {
          enabledModules: ["budgets", "projects", "subscriptions_cards"],
        },
      });
      expect(disableLoansRes.statusCode).toBe(200);

      const afterDisable = await withScope(
        userA.ctx,
        async (tx) => {
          const repStd = await report(tx, "mine", JunePeriod.from, JunePeriod.to);
          const budgetsStd = await evaluateBudgets(tx, "mine", "2026-06-15");
          const fc = await computeForecast(tx, {
            months: 3,
            view: "mine",
            asOf: "2026-06-15",
          });
          const txBlockers = await blockers(tx, [seedA.lentTxId]);
          return { repStd, budgetsStd, fc, txBlockers };
        },
        { pool: appPool },
      );
      expect(afterDisable.repStd.income).toBe(0n);
      expect(afterDisable.repStd.expense).toBe(21334n);
      expect(
        afterDisable.budgetsStd.budgets.find((b) => b.id === seedA.budgetId)!
          .spentMinor,
      ).toBe(14000n);
      expect(afterDisable.fc.historyBasis.monthlyVariableExpenseMinor).toBe(
        "10000",
      );
      expect(afterDisable.txBlockers.get(seedA.lentTxId)).toContain(
        "LINKED_PERSONAL_LOAN",
      );

      // Direct void on linked transaction -> 409 LINKED_PERSONAL_LOAN even while personal_loans is disabled!
      const voidRes = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${seedA.lentTxId}/void`,
        headers: mutatingHeaders(userA),
        payload: { revision: "1" },
      });
      expect(voidRes.statusCode).toBe(409);
      expect((voidRes.json() as { code: string }).code).toBe(
        "LINKED_PERSONAL_LOAN",
      );

      // Direct PATCH shrinking amount below allocated personal_loans -> 409 LINKED_PERSONAL_LOAN
      const shrinkRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/transactions/${seedA.lentTxId}`,
        headers: mutatingHeaders(userA),
        payload: { revision: "1", amountMinor: "-10000" },
      });
      expect(shrinkRes.statusCode).toBe(409);
      expect((shrinkRes.json() as { code: string }).code).toBe(
        "LINKED_PERSONAL_LOAN",
      );

      // Re-enable personal_loans for export/restore verification
      const reEnableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(userA),
        payload: {
          enabledModules: [
            "personal_loans",
            "budgets",
            "projects",
            "subscriptions_cards",
          ],
        },
      });
      expect(reEnableRes.statusCode).toBe(200);

      // 13. Export & Restore round-trip + tamper rejection
      expect(EXPORTABLE_TABLES.map((t) => t.tableName)).toContain(
        "local_parties",
      );
      expect(EXPORTABLE_TABLES.map((t) => t.tableName)).toContain(
        "personal_loans",
      );
      const restoreNames = RESTORE_SECTIONS.map((s) => s.tableName);
      expect(restoreNames).toContain("local_parties");
      expect(restoreNames).toContain("personal_loans");
      expect(restoreNames.indexOf("local_parties")).toBeLessThan(
        restoreNames.indexOf("personal_loans"),
      );
      expect(restoreNames.indexOf("splits")).toBeLessThan(
        restoreNames.indexOf("personal_loans"),
      );

      const exportedStream = exportAll(userA.ctx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        keyring,
      });
      const exportedZip = await collectZipBytes(exportedStream);

      const userRestore = await signUpUser(app, "restore-target");
      const plan = await planRestore(userRestore.ctx, exportedZip, {
        pool: appPool,
        includePrivate: true,
        includeShared: true,
      });
      expect(plan.counts.local_parties).toBeGreaterThanOrEqual(4);
      expect(plan.counts.personal_loans).toBeGreaterThanOrEqual(8);
      expect(plan.modules).toContain("personal_loans");

      await withScope(
        userRestore.ctx,
        (tx) =>
          restoreArchive(tx, userRestore.ctx, exportedZip, plan.digest, {
            keyring,
            includePrivate: true,
            includeShared: true,
          }),
        { pool: appPool },
      );

      const restoredCheck = await withScope(
        userRestore.ctx,
        async (tx) => {
          const settlements = await getPersonalSettlements(
            tx,
            "mine",
            "2026-06-15",
          );
          const rep = await report(tx, "mine", JunePeriod.from, JunePeriod.to);
          return { settlements, rep };
        },
        { pool: appPool },
      );
      expect(restoredCheck.settlements.value).toHaveLength(
        settlementsReport.value!.length,
      );
      expect(restoredCheck.rep.income).toBe(0n);
      expect(restoredCheck.rep.expense).toBe(21334n);

      // Tamper check: archive with over-allocated personal_loans rejected by planRestore
      const reader = new ZipReader(new Uint8ArrayReader(exportedZip));
      const entries = await reader.getEntries();
      const writer = new ZipWriter(new Uint8ArrayWriter());
      let manifestObj: Record<string, unknown> | null = null;
      const fileEntries = new Map<string, Uint8Array>();
      for (const entry of entries) {
        if (entry.directory) continue;
        const raw = await entry.getData(new Uint8ArrayWriter());
        if (entry.filename === "manifest.json") {
          manifestObj = JSON.parse(Buffer.from(raw).toString("utf8")) as Record<
            string,
            unknown
          >;
        } else {
          fileEntries.set(entry.filename, raw);
        }
      }
      await reader.close();
      const plJsonRaw = fileEntries.get("personal_loans.json")!;
      const plRows = JSON.parse(
        Buffer.from(plJsonRaw).toString("utf8"),
      ) as Array<Record<string, unknown>>;
      const linkedRow = plRows.find((r) => r.transaction_id !== null)!;
      linkedRow.principal_minor = "999999999";
      const tamperedPlBytes = new Uint8Array(
        Buffer.from(JSON.stringify(plRows, null, 2), "utf8"),
      );
      fileEntries.set("personal_loans.json", tamperedPlBytes);
      const manifestFiles = manifestObj!.files as Array<{
        path: string;
        sha256: string;
        bytes: number;
      }>;
      const plEntry = manifestFiles.find((f) => f.path === "personal_loans.json")!;
      plEntry.sha256 = crypto
        .createHash("sha256")
        .update(tamperedPlBytes)
        .digest("hex");
      plEntry.bytes = tamperedPlBytes.byteLength;
      await writer.add(
        "manifest.json",
        new Uint8ArrayReader(
          new Uint8Array(Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8")),
        ),
      );
      for (const [name, bytes] of fileEntries.entries()) {
        await writer.add(name, new Uint8ArrayReader(bytes));
      }
      const tamperedZip = await writer.close();

      const userTamper = await signUpUser(app, "restore-tamper");
      await expect(
        planRestore(userTamper.ctx, tamperedZip, {
          pool: appPool,
          includePrivate: true,
          includeShared: true,
        }),
      ).rejects.toMatchObject({ statusCode: 422 });

      // 14. OpenAPI live parity, EN/PL locale parity & UI no-auto-contact checks
      const liveOpenApiRes = await app.inject({
        method: "GET",
        url: "/api/v1/openapi.json",
        headers: {
          cookie: userA.jar.header(),
          "x-workspace-id": userA.workspaceId,
        },
      });
      expect(liveOpenApiRes.statusCode).toBe(200);
      const generatedOpenApi = JSON.parse(
        serializeOpenApiDocument(buildOpenApiDocument()),
      );
      expect(liveOpenApiRes.json()).toEqual(generatedOpenApi);

      expect(() => assertM3v2Namespaces()).not.toThrow();
      const enNs = loadWebLocaleNamespaces("en");
      const plNs = loadWebLocaleNamespaces("pl");
      const enDay0 = enNs.day0 as {
        day0: { rollback: { reasons: Record<string, string> } };
      };
      const plDay0 = plNs.day0 as {
        day0: { rollback: { reasons: Record<string, string> } };
      };
      expect(enDay0.day0.rollback.reasons.LINKED_PERSONAL_LOAN).toBeTruthy();
      expect(plDay0.day0.rollback.reasons.LINKED_PERSONAL_LOAN).toBeTruthy();

      const repoRoot = path.resolve(import.meta.dirname, "../..");
      const personalLoansUi = await fs.readFile(
        path.join(repoRoot, "apps/web/src/features/PersonalLoans.tsx"),
        "utf8",
      );
      expect(personalLoansUi).not.toMatch(/\bstyle=/);
      expect(personalLoansUi).not.toMatch(
        /text-muted-foreground|destructive|text-primary|text-foreground/,
      );
      expect(personalLoansUi).not.toMatch(/mailto:|sms:|tel:/i);
    } finally {
      await app.close();
    }
  }, 120_000);

  it("covers all review-fix regressions: report watermark invalidation, deterministic multi-split remainder, filtered partyId perspective, restore mixed whole/split & currency validation, projects split-loan & multi-part proration, transfer-split typicalSpend alignment, and ?txId= lookup", async () => {
    // 1. Critical #2: deterministic remainder allocation regardless of input line order
    const txId = crypto.randomUUID();
    const spLow = "00000000-0000-4000-8000-000000000001";
    const spHigh = "00000000-0000-4000-8000-000000000002";
    const loanInput = [
      {
        transactionId: txId,
        splitId: null,
        kind: "expense" as const,
        principalMinor: 10001n,
      },
    ];
    const orderA = [
      { transactionId: txId, splitId: spLow, sourceMinor: -10000n, signedBaseMinor: -10000n },
      { transactionId: txId, splitId: spHigh, sourceMinor: -10000n, signedBaseMinor: -10000n },
    ];
    const orderB = [
      { transactionId: txId, splitId: spHigh, sourceMinor: -10000n, signedBaseMinor: -10000n },
      { transactionId: txId, splitId: spLow, sourceMinor: -10000n, signedBaseMinor: -10000n },
    ];
    applyPersonalLoanAdjustmentsToLines(orderA, loanInput, { cautious: false });
    applyPersonalLoanAdjustmentsToLines(orderB, loanInput, { cautious: false });
    const bySplitA = new Map(orderA.map((l) => [l.splitId, l.signedBaseMinor]));
    const bySplitB = new Map(orderB.map((l) => [l.splitId, l.signedBaseMinor]));
    expect(bySplitA.get(spLow)).toBe(-4999n);
    expect(bySplitA.get(spHigh)).toBe(-5000n);
    expect(bySplitB.get(spLow)).toBe(bySplitA.get(spLow));
    expect(bySplitB.get(spHigh)).toBe(bySplitA.get(spHigh));

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    try {
      const user = await signUpUser(app, "revfix");
      const otherUser = await signUpUser(app, "revfix-other");

      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(user),
        payload: { enabledModules: ["personal_loans", "projects", "budgets"] },
      });
      expect(enableRes.statusCode, enableRes.body).toBe(200);

      const seeded = await withScope(
        user.ctx,
        async (tx) => {
          const acc = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'RevFix PLN', 'checking', 'PLN', 200000, '2026-01-01')
             RETURNING id`,
            [user.workspaceId, user.privateScopeId, user.userId],
          );
          const accountId = acc.rows[0]!.id;

          const expCat = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Food', 'expense')
             RETURNING id`,
            [user.workspaceId, user.privateScopeId, user.userId],
          );
          const xferCat = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Internal Transfer', 'transfer')
             RETURNING id`,
            [user.workspaceId, user.privateScopeId, user.userId],
          );
          const foodCatId = expCat.rows[0]!.id;
          const transferCatId = xferCat.rows[0]!.id;

          const bud = await tx.client.query<{ id: string }>(
            `INSERT INTO public.budgets (
               workspace_id, scope_id, owner_user_id, visibility,
               name, period_kind, limit_minor, rollover, starts_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Food July', 'monthly', 50000, false, '2026-07-01')
             RETURNING id`,
            [user.workspaceId, user.privateScopeId, user.userId],
          );
          await tx.client.query(
            `INSERT INTO public.budget_categories (
               workspace_id, scope_id, owner_user_id, visibility, budget_id, category_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid)`,
            [
              user.workspaceId,
              user.privateScopeId,
              user.userId,
              bud.rows[0]!.id,
              foodCatId,
            ],
          );

          // June dinner -30000n for watermark & filtered partyId tests
          const juneDinnerTxId = await post(
            tx,
            accountId,
            {
              booked: "2026-06-10",
              occurred: "2026-06-10",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "Bistro",
              title: "Dinner for 3",
              sourceId: null,
            },
            identityPlnQuote("2026-06-10"),
            { categoryId: foodCatId },
          );

          // July split tx mixing expense (-6000n) + transfer (-4000n) for Important #4
          const mixedSplitTxId = await post(
            tx,
            accountId,
            {
              booked: "2026-07-05",
              occurred: "2026-07-05",
              amount: { minor: -10000n, currency: "PLN" },
              payee: "MixedSplit",
              title: "Expense + transfer",
              sourceId: null,
            },
            identityPlnQuote("2026-07-05"),
          );
          await split(tx, mixedSplitTxId, [
            { category: foodCatId, minor: -6000n, note: "Food part" },
            { category: transferCatId, minor: -4000n, note: "Transfer part" },
          ]);

          // Aug split tx (-20000n + -10000n) for Projects whole-tx part with split-level personal loan
          const projSplitTxId = await post(
            tx,
            accountId,
            {
              booked: "2026-08-05",
              occurred: "2026-08-05",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "HotelSplit",
              title: "Shared room + own breakfast",
              sourceId: null,
            },
            identityPlnQuote("2026-08-05"),
          );
          await split(tx, projSplitTxId, [
            { category: foodCatId, minor: -20000n, note: "Shared room" },
            { category: foodCatId, minor: -10000n, note: "Own breakfast" },
          ]);
          const projSpRows = await tx.client.query<{ id: string }>(
            `SELECT id FROM public.splits WHERE transaction_id = $1::uuid ORDER BY position ASC`,
            [projSplitTxId],
          );

          // Aug multi-part odd receivable tx (-30000n)
          const projMultiPartTxId = await post(
            tx,
            accountId,
            {
              booked: "2026-08-06",
              occurred: "2026-08-06",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "Excursion",
              title: "Split across two parts",
              sourceId: null,
            },
            identityPlnQuote("2026-08-06"),
            { categoryId: foodCatId },
          );

          // Inflow tx (+25000n) for ?txId= / GET /transactions?id= test
          const inflowTxId = await post(
            tx,
            accountId,
            {
              booked: "2026-05-01",
              occurred: "2026-05-01",
              amount: { minor: 25000n, currency: "PLN" },
              payee: "Piotr",
              title: "Borrowed cash",
              sourceId: null,
            },
            identityPlnQuote("2026-05-01"),
          );

          return {
            foodCatId,
            budgetId: bud.rows[0]!.id,
            juneDinnerTxId,
            mixedSplitTxId,
            projSplitTxId,
            projSplitSharedId: projSpRows.rows[0]!.id,
            projMultiPartTxId,
            inflowTxId,
          };
        },
        { pool: appPool },
      );

      // 2. Critical #1: HTTP /api/v1/reports/cashflow watermark invalidates immediately on POST & DELETE /personal-loans
      const cfBeforeRes = await app.inject({
        method: "GET",
        url: "/api/v1/reports/cashflow?view=mine&from=2026-06-01&to=2026-07-01",
        headers: {
          cookie: user.jar.header(),
          "x-workspace-id": user.workspaceId,
        },
      });
      expect(cfBeforeRes.statusCode, cfBeforeRes.body).toBe(200);
      expect(
        (cfBeforeRes.json() as { report: { expense: string } }).report.expense,
      ).toBe("30000");

      const createDinnerRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.juneDinnerTxId,
          splitMode: "equal",
          includeOwnShare: true,
          participants: [{ partyAlias: "Ala" }, { partyAlias: "Ola" }],
        },
      });
      expect(createDinnerRes.statusCode, createDinnerRes.body).toBe(201);
      const createdDinner = createDinnerRes.json() as {
        claims: Array<{ id: string; partyId: string; partyAlias: string }>;
      };
      const alaClaim = createdDinner.claims.find((c) => c.partyAlias === "Ala")!;

      // Immediately re-query cached HTTP report endpoint -> MUST NOT be stale 30000!
      const cfAfterPostRes = await app.inject({
        method: "GET",
        url: "/api/v1/reports/cashflow?view=mine&from=2026-06-01&to=2026-07-01",
        headers: {
          cookie: user.jar.header(),
          "x-workspace-id": user.workspaceId,
        },
      });
      expect(cfAfterPostRes.statusCode).toBe(200);
      expect(
        (cfAfterPostRes.json() as { report: { expense: string } }).report
          .expense,
      ).toBe("10000");

      // 3. Important #1: Filtered GET /api/v1/personal-loans?partyId=<ala> preserves true ownStandardMinor=10000 (not 20000!)
      const filteredRes = await app.inject({
        method: "GET",
        url: `/api/v1/personal-loans?view=mine&asOf=2026-06-15&partyId=${alaClaim.partyId}`,
        headers: {
          cookie: user.jar.header(),
          "x-workspace-id": user.workspaceId,
        },
      });
      expect(filteredRes.statusCode, filteredRes.body).toBe(200);
      const filteredBody = filteredRes.json() as {
        claims: Array<{ id: string; partyAlias: string }>;
        perspectives: Array<{
          transactionId: string;
          ownStandardMinor: string;
          ownMinor: string;
          receivableMinor: string;
        }>;
        totalsByCurrency: Array<{
          currency: string;
          ownStandardMinor: string;
          receivableMinor: string;
        }>;
      };
      expect(filteredBody.claims).toHaveLength(1);
      expect(filteredBody.claims[0]!.partyAlias).toBe("Ala");
      expect(filteredBody.perspectives).toHaveLength(1);
      expect(filteredBody.perspectives[0]!.ownStandardMinor).toBe("10000");
      expect(filteredBody.perspectives[0]!.ownMinor).toBe("10000");
      expect(filteredBody.totalsByCurrency[0]!.ownStandardMinor).toBe("10000");
      expect(filteredBody.totalsByCurrency[0]!.receivableMinor).toBe("10000");

      // Delete both claims -> cached HTTP report immediately bounces back to 30000
      for (const claim of createdDinner.claims) {
        const delRes = await app.inject({
          method: "DELETE",
          url: `/api/v1/personal-loans/${claim.id}`,
          headers: mutatingHeaders(user),
        });
        expect(delRes.statusCode).toBe(204);
      }
      const cfAfterDelRes = await app.inject({
        method: "GET",
        url: "/api/v1/reports/cashflow?view=mine&from=2026-06-01&to=2026-07-01",
        headers: {
          cookie: user.jar.header(),
          "x-workspace-id": user.workspaceId,
        },
      });
      expect(cfAfterDelRes.statusCode).toBe(200);
      expect(
        (cfAfterDelRes.json() as { report: { expense: string } }).report
          .expense,
      ).toBe("30000");

      // 4. Important #4: report(), typicalSpend(), and evaluateBudgets() agree on split tx mixing transfer category + whole-tx loan
      const mixedLoanRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.mixedSplitTxId,
          partyAlias: "Kuba",
          principalMinor: "4000",
          ownMinor: "2000",
        },
      });
      expect(mixedLoanRes.statusCode, mixedLoanRes.body).toBe(201);

      const julyChecks = await withScope(
        user.ctx,
        async (tx) => {
          const rep = await report(tx, "mine", "2026-07-01", "2026-08-01");
          const typ = await typicalSpend(
            tx,
            "mine",
            { from: "2026-07-01", to: "2026-08-01" },
            true,
          );
          const buds = await evaluateBudgets(tx, "mine", "2026-07-15");
          return { rep, typ, buds };
        },
        { pool: appPool },
      );
      expect(julyChecks.rep.expense).toBe(2000n);
      expect(julyChecks.typ.value).toBe(2000n);
      expect(
        julyChecks.buds.budgets.find((b) => b.id === seeded.budgetId)!
          .spentMinor,
      ).toBe(2000n);

      // 5. Important #3: Projects surfaces split-level personal loans on whole-tx parts AND never over-attributes across multiple partial parts
      const splitRoomLoanRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.projSplitTxId,
          splitId: seeded.projSplitSharedId,
          partyAlias: "Zosia",
          principalMinor: "10000",
          ownMinor: "10000",
        },
      });
      expect(splitRoomLoanRes.statusCode, splitRoomLoanRes.body).toBe(201);

      const oddProjLoanRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.projMultiPartTxId,
          splitMode: "exact",
          includeOwnShare: true,
          ownExactMinor: "9999",
          participants: [
            { partyAlias: "Ala", exactMinor: "10001" },
            { partyAlias: "Ola", exactMinor: "10000" },
          ],
        },
      });
      expect(oddProjLoanRes.statusCode, oddProjLoanRes.body).toBe(201);

      const projARes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: mutatingHeaders(user),
        payload: {
          visibility: "private",
          name: "Split Loan Project",
          currency: "PLN",
          budgetMinor: "50000",
        },
      });
      expect(projARes.statusCode).toBe(201);
      const projAId = (projARes.json() as { project: { id: string } }).project.id;

      // Allocate WHOLE split tx (30000n, splitId null) to Project A -> must pick up 10000n split-level loan!
      const partARes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${projAId}/parts`,
        headers: mutatingHeaders(user),
        payload: {
          partKind: "expense",
          transactionId: seeded.projSplitTxId,
          minor: "30000",
        },
      });
      expect(partARes.statusCode, partARes.body).toBe(201);

      const projAStatus = await withScope(
        user.ctx,
        (tx) => getProjectStatus(tx, projAId, "2026-08-15"),
        { pool: appPool },
      );
      expect(projAStatus.value?.spent).toBe(30000n);
      expect(projAStatus.value?.expected).toBe(10000n);
      expect(projAStatus.value?.estimate).toBe(20000n);

      // Project B: TWO partial whole-tx parts (15000n + 15000n) on 30000n tx with 20001n receivable -> MUST be 20001n, NEVER 20002n!
      const projBRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: mutatingHeaders(user),
        payload: {
          visibility: "private",
          name: "Multi-Part Proration Project",
          currency: "PLN",
          budgetMinor: "50000",
        },
      });
      expect(projBRes.statusCode).toBe(201);
      const projBId = (projBRes.json() as { project: { id: string } }).project.id;

      for (let i = 0; i < 2; i += 1) {
        const pRes = await app.inject({
          method: "POST",
          url: `/api/v1/projects/${projBId}/parts`,
          headers: mutatingHeaders(user),
          payload: {
            partKind: "expense",
            transactionId: seeded.projMultiPartTxId,
            minor: "15000",
          },
        });
        expect(pRes.statusCode, pRes.body).toBe(201);
      }

      const projBStatus = await withScope(
        user.ctx,
        (tx) => getProjectStatus(tx, projBId, "2026-08-15"),
        { pool: appPool },
      );
      expect(projBStatus.value?.spent).toBe(30000n);
      expect(projBStatus.value?.expected).toBe(20001n);
      expect(projBStatus.value?.estimate).toBe(9999n);

      // 6. Important #2: Restore pre-validation catches invalid currency on unlinked claims AND mixed whole/split expense+lent in BOTH orders
      const unlinkedRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "lent",
          partyAlias: "UnlinkedFriend",
          principalMinor: "5000",
          currency: "PLN",
          occurredOn: "2026-08-10",
        },
      });
      expect(unlinkedRes.statusCode).toBe(201);

      const baseZip = await collectZipBytes(
        exportAll(user.ctx, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
        }),
      );

      const buildTamperedZip = async (
        mutateRows: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
      ): Promise<Uint8Array> => {
        const r = new ZipReader(new Uint8ArrayReader(baseZip));
        const ents = await r.getEntries();
        const w = new ZipWriter(new Uint8ArrayWriter());
        let manifest: Record<string, unknown> | null = null;
        const files = new Map<string, Uint8Array>();
        for (const ent of ents) {
          if (ent.directory) continue;
          const data = await ent.getData(new Uint8ArrayWriter());
          if (ent.filename === "manifest.json") {
            manifest = JSON.parse(Buffer.from(data).toString("utf8")) as Record<
              string,
              unknown
            >;
          } else {
            files.set(ent.filename, data);
          }
        }
        await r.close();
        const origRows = JSON.parse(
          Buffer.from(files.get("personal_loans.json")!).toString("utf8"),
        ) as Array<Record<string, unknown>>;
        const nextRows = mutateRows(origRows);
        const nextBytes = new Uint8Array(
          Buffer.from(JSON.stringify(nextRows, null, 2), "utf8"),
        );
        files.set("personal_loans.json", nextBytes);
        const mFiles = manifest!.files as Array<{
          path: string;
          sha256: string;
          bytes: number;
        }>;
        const entry = mFiles.find((f) => f.path === "personal_loans.json")!;
        entry.sha256 = crypto.createHash("sha256").update(nextBytes).digest("hex");
        entry.bytes = nextBytes.byteLength;
        await w.add(
          "manifest.json",
          new Uint8ArrayReader(
            new Uint8Array(Buffer.from(JSON.stringify(manifest, null, 2), "utf8")),
          ),
        );
        for (const [k, v] of files.entries()) {
          await w.add(k, new Uint8ArrayReader(v));
        }
        return w.close();
      };

      // 6a. Invalid currency on unlinked claim
      const badCcyZip = await buildTamperedZip((rows) =>
        rows.map((r) => (r.transaction_id === null ? { ...r, currency: "ZZZ" } : r)),
      );
      const tUser1 = await signUpUser(app, "tamper-ccy");
      await expect(
        planRestore(tUser1.ctx, badCcyZip, {
          pool: appPool,
          includePrivate: true,
          includeShared: true,
        }),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "ARCHIVE_INVALID_PERSONAL_LOAN",
      });

      // 6b & 6c. Mixed whole-tx 'lent' + split 'expense' on same tx in BOTH row orders!
      const makeMixedZip = (wholeFirst: boolean) =>
        buildTamperedZip((rows) => {
          const splitRow = rows.find((r) => r.split_id !== null)!;
          const unlinkedRow = rows.find((r) => r.transaction_id === null)!;
          const wholeLentRow = {
            ...splitRow,
            id: unlinkedRow.id,
            split_id: null,
            kind: "lent",
            principal_minor: "1000",
            own_minor: "0",
          };
          const rest = rows.filter(
            (r) => r.id !== splitRow.id && r.id !== unlinkedRow.id,
          );
          return wholeFirst
            ? [...rest, wholeLentRow, splitRow]
            : [...rest, splitRow, wholeLentRow];
        });

      for (const wholeFirst of [true, false]) {
        const mixedZip = await makeMixedZip(wholeFirst);
        const tUser = await signUpUser(
          app,
          wholeFirst ? "tamper-mix-wf" : "tamper-mix-sf",
        );
        await expect(
          planRestore(tUser.ctx, mixedZip, {
            pool: appPool,
            includePrivate: true,
            includeShared: true,
          }),
        ).rejects.toMatchObject({
          statusCode: 422,
          code: "ARCHIVE_INVALID_PERSONAL_LOAN",
        });
      }

      // 7. Important #6: GET /api/v1/transactions?id=<uuid> supports deep-link ?txId= lookup (including inflow & RLS isolation)
      const byIdRes = await app.inject({
        method: "GET",
        url: `/api/v1/transactions?view=mine&id=${seeded.inflowTxId}&limit=1`,
        headers: {
          cookie: user.jar.header(),
          "x-workspace-id": user.workspaceId,
        },
      });
      expect(byIdRes.statusCode, byIdRes.body).toBe(200);
      const byIdBody = byIdRes.json() as {
        transactions: Array<{ id: string; amountMinor: string }>;
      };
      expect(byIdBody.transactions).toHaveLength(1);
      expect(byIdBody.transactions[0]!.id).toBe(seeded.inflowTxId);
      expect(byIdBody.transactions[0]!.amountMinor).toBe("25000");

      const foreignByIdRes = await app.inject({
        method: "GET",
        url: `/api/v1/transactions?view=all&id=${seeded.inflowTxId}&limit=1`,
        headers: {
          cookie: otherUser.jar.header(),
          "x-workspace-id": otherUser.workspaceId,
        },
      });
      expect(foreignByIdRes.statusCode).toBe(200);
      expect(
        (foreignByIdRes.json() as { transactions: unknown[] }).transactions,
      ).toHaveLength(0);

      // 8. Important #5 & #6 static UI guards
      const repoRoot = path.resolve(import.meta.dirname, "../..");
      const quickEntrySrc = await fs.readFile(
        path.join(repoRoot, "apps/web/src/features/QuickEntry.tsx"),
        "utf8",
      );
      const personalLoansSrc = await fs.readFile(
        path.join(repoRoot, "apps/web/src/features/PersonalLoans.tsx"),
        "utf8",
      );
      const participantErrIdx = quickEntrySrc.indexOf(
        "personalLoans.errors.participantRequired",
      );
      const txSubmitFetchIdx = quickEntrySrc.indexOf(
        'const res = await fetch("/api/v1/transactions"',
      );
      expect(participantErrIdx).toBeGreaterThan(-1);
      expect(txSubmitFetchIdx).toBeGreaterThan(-1);
      expect(participantErrIdx).toBeLessThan(txSubmitFetchIdx);
      expect(personalLoansSrc).toContain("&id=${encodeURIComponent(deepLinkTxId)}");
      expect(personalLoansSrc).toContain('setKind("borrowed")');
    } finally {
      await app.close();
    }
  }, 120_000);

  it("hardens cross-model audit findings I1, I2, I4, I5, I9, and I10 (bank vs economic cashflow separation, proportional project/receivable overlap, mixed whole/split perspective dedup, order-independent largest-remainder, concurrent alias creation, and UI scope isolation)", async () => {
    // ---- I5 (core): splitPersonalExpense deterministic regardless of participant order ----
    const splitOrder1 = splitPersonalExpense({
      totalMinor: 10001n,
      mode: "equal",
      participants: [{ id: "alpha" }, { id: "beta" }, { id: "gamma" }],
    });
    const splitOrder2 = splitPersonalExpense({
      totalMinor: 10001n,
      mode: "equal",
      participants: [{ id: "gamma" }, { id: "alpha" }, { id: "beta" }],
    });
    const map1 = new Map(splitOrder1.shares.map((p) => [p.id, p.minor]));
    const map2 = new Map(splitOrder2.shares.map((p) => [p.id, p.minor]));
    expect(map2.get("alpha")).toBe(map1.get("alpha"));
    expect(map2.get("beta")).toBe(map1.get("beta"));
    expect(map2.get("gamma")).toBe(map1.get("gamma"));
    expect(
      (map1.get("alpha") ?? 0n) +
        (map1.get("beta") ?? 0n) +
        (map1.get("gamma") ?? 0n),
    ).toBe(10001n);

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    try {
      const user = await signUpUser(app, "audit-pl");
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(user),
        payload: {
          enabledModules: ["personal_loans", "projects", "subscriptions_cards"],
        },
      });
      expect(enableRes.statusCode, enableRes.body).toBe(200);

      const seeded = await withScope(
        user.ctx,
        async (tx) => {
          const accId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Audit PL PLN', 'checking', 'PLN', 500000, '2026-01-01')
               RETURNING id`,
              [user.workspaceId, user.privateScopeId, user.userId],
            )
          ).rows[0]!.id;
          const catId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.categories (
                 workspace_id, scope_id, owner_user_id, visibility, name, kind
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Dining', 'expense')
               RETURNING id`,
              [user.workspaceId, user.privateScopeId, user.userId],
            )
          ).rows[0]!.id;

          // I1: -30000 dinner in June (2026-06-10)
          const i1DinnerTx = await post(
            tx,
            accId,
            {
              booked: "2026-06-10",
              occurred: "2026-06-10",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "Restauracja",
              title: "Dinner for 3",
              sourceId: null,
            },
            identityPlnQuote("2026-06-10"),
            { categoryId: catId },
          );

          // I2: -10000 expense in July (2026-07-10) with 4000 receivable (own=6000) + 5000 excluded project (50%)
          const i2OverlapTx = await post(
            tx,
            accId,
            {
              booked: "2026-07-10",
              occurred: "2026-07-10",
              amount: { minor: -10000n, currency: "PLN" },
              payee: "CampGear",
              title: "Shared trip gear",
              sourceId: null,
            },
            identityPlnQuote("2026-07-10"),
            { categoryId: catId },
          );

          // I4: -10000 tx with -6000 & -4000 splits, mixed whole-tx + split claims
          const i4MixedTx = await post(
            tx,
            accId,
            {
              booked: "2026-08-10",
              occurred: "2026-08-10",
              amount: { minor: -10000n, currency: "PLN" },
              payee: "MixedPersp",
              title: "Mixed split + whole",
              sourceId: null,
            },
            identityPlnQuote("2026-08-10"),
          );
          await split(tx, i4MixedTx, [
            { category: catId, minor: -6000n, note: "Part A" },
            { category: catId, minor: -4000n, note: "Part B" },
          ]);
          const i4SplitAId = (
            await tx.client.query<{ id: string }>(
              "SELECT id FROM public.splits WHERE transaction_id = $1::uuid ORDER BY position ASC",
              [i4MixedTx],
            )
          ).rows[0]!.id;

          // I5 (HTTP): two -10001 transactions for permutation invariance
          const i5TxA = await post(
            tx,
            accId,
            {
              booked: "2026-09-01",
              occurred: "2026-09-01",
              amount: { minor: -10001n, currency: "PLN" },
              payee: "TieOrder1",
              title: "Order A",
              sourceId: null,
            },
            identityPlnQuote("2026-09-01"),
            { categoryId: catId },
          );
          const i5TxB = await post(
            tx,
            accId,
            {
              booked: "2026-09-02",
              occurred: "2026-09-02",
              amount: { minor: -10001n, currency: "PLN" },
              payee: "TieOrder2",
              title: "Order B",
              sourceId: null,
            },
            identityPlnQuote("2026-09-02"),
            { categoryId: catId },
          );

          // I9: two -6000 transactions for concurrent inline alias creation in opposite orders
          const i9Tx1 = await post(
            tx,
            accId,
            {
              booked: "2026-09-05",
              occurred: "2026-09-05",
              amount: { minor: -6000n, currency: "PLN" },
              payee: "Conc1",
              title: "Conc1",
              sourceId: null,
            },
            identityPlnQuote("2026-09-05"),
            { categoryId: catId },
          );
          const i9Tx2 = await post(
            tx,
            accId,
            {
              booked: "2026-09-06",
              occurred: "2026-09-06",
              amount: { minor: -6000n, currency: "PLN" },
              payee: "Conc2",
              title: "Conc2",
              sourceId: null,
            },
            identityPlnQuote("2026-09-06"),
            { categoryId: catId },
          );

          return {
            i1DinnerTx,
            i2OverlapTx,
            i4MixedTx,
            i4SplitAId,
            i5TxA,
            i5TxB,
            i9Tx1,
            i9Tx2,
          };
        },
        { pool: appPool },
      );

      // ---- I1: Cashflow separates bank movement (-30000) from economic consumption (-10000) ----
      const i1LoanRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.i1DinnerTx,
          splitMode: "equal",
          includeOwnShare: true,
          participants: [{ partyAlias: "Ala" }, { partyAlias: "Ola" }],
        },
      });
      expect(i1LoanRes.statusCode, i1LoanRes.body).toBe(201);

      const i1RepCore = await withScope(
        user.ctx,
        (tx) => report(tx, "mine", "2026-06-01", "2026-07-01"),
        { pool: appPool },
      );
      expect(i1RepCore.expense).toBe(10000n);
      expect(i1RepCore.economicExpense).toBe(10000n);
      expect(i1RepCore.net).toBe(-10000n);
      expect(i1RepCore.economicNet).toBe(-10000n);
      expect(i1RepCore.writeOffExpense).toBe(0n);
      expect(i1RepCore.bankIncome).toBe(0n);
      expect(i1RepCore.bankExpense).toBe(30000n);
      expect(i1RepCore.bankNet).toBe(-30000n);
      expect(i1RepCore.bankDeficit).toBe(30000n);
      const bankFlowSum = i1RepCore.bankFlows
        .filter((f) => f.source === "pool")
        .reduce((acc, f) => acc + f.amountMinor, 0n);
      expect(bankFlowSum).toBe(30000n);

      const i1RepHttp = await app.inject({
        method: "GET",
        url: "/api/v1/reports/cashflow?view=mine&from=2026-06-01&to=2026-07-01",
        headers: {
          cookie: user.jar.header(),
          "x-workspace-id": user.workspaceId,
        },
      });
      expect(i1RepHttp.statusCode, i1RepHttp.body).toBe(200);
      const i1RepDto = (i1RepHttp.json() as { report: Record<string, unknown> })
        .report;
      expect(i1RepDto.expense).toBe("10000");
      expect(i1RepDto.economicExpense).toBe("10000");
      expect(i1RepDto.bankExpense).toBe("30000");
      expect(i1RepDto.bankNet).toBe("-30000");
      expect(i1RepDto.writeOffExpense).toBe("0");

      // ---- I2: Proportional project + receivable exclusion (10000 expense, 4000 receivable => 6000 own, 50% project => 3000 excluded, 3000 typical!) ----
      const i2LoanRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.i2OverlapTx,
          partyAlias: "Kamil",
          principalMinor: "4000",
          ownMinor: "6000",
        },
      });
      expect(i2LoanRes.statusCode, i2LoanRes.body).toBe(201);

      const i2ProjRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: mutatingHeaders(user),
        payload: {
          visibility: "private",
          name: "I2 Excluded Trip",
          currency: "PLN",
          budgetMinor: "50000",
          excludeTypical: true,
        },
      });
      expect(i2ProjRes.statusCode).toBe(201);
      const i2ProjId = (i2ProjRes.json() as { project: { id: string } }).project.id;
      const i2PartRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${i2ProjId}/parts`,
        headers: mutatingHeaders(user),
        payload: {
          partKind: "expense",
          transactionId: seeded.i2OverlapTx,
          minor: "5000",
        },
      });
      expect(i2PartRes.statusCode, i2PartRes.body).toBe(201);

      const i2Typicals = await withScope(
        user.ctx,
        async (tx) => {
          const withProj = await typicalSpend(
            tx,
            "mine",
            { from: "2026-07-01", to: "2026-08-01" },
            true,
          );
          const withoutProj = await typicalSpend(
            tx,
            "mine",
            { from: "2026-07-01", to: "2026-08-01" },
            false,
          );
          return { withProj, withoutProj };
        },
        { pool: appPool },
      );
      expect(i2Typicals.withProj.value).toBe(6000n);
      expect(i2Typicals.withoutProj.value).toBe(3000n); // NOT 1000n!

      // Forecast also applies proportional overlap exclusion cleanly:
      const i2FcExcl = await withScope(
        user.ctx,
        (tx) =>
          computeForecast(tx, {
            view: "mine",
            months: 3,
            asOf: "2026-08-01",
            excludeTypicalProjects: true,
          }),
        { pool: appPool },
      );
      // Trailing 3 months [2026-05-01..2026-08-01): June own = 10000, July own = 6000, excluded project = 3000 -> total = 13000!
      expect(i2FcExcl.historyBasis.excludedProjectExpenseMinor).toBe("3000");
      expect(i2FcExcl.historyBasis.totalVariableExpenseMinor).toBe("13000");

      // ---- I4: Mixed whole-tx + split claims on same tx never duplicate cashflow in perspectives ----
      const i4SplitClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.i4MixedTx,
          splitId: seeded.i4SplitAId,
          partyAlias: "Marek",
          principalMinor: "2000",
          ownMinor: "4000",
        },
      });
      expect(i4SplitClaimRes.statusCode, i4SplitClaimRes.body).toBe(201);
      const i4WholeClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.i4MixedTx,
          partyAlias: "Tomek",
          principalMinor: "2000",
          ownMinor: "2000",
        },
      });
      expect(i4WholeClaimRes.statusCode, i4WholeClaimRes.body).toBe(201);

      const i4ListRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-loans?view=mine",
        headers: {
          cookie: user.jar.header(),
          "x-workspace-id": user.workspaceId,
        },
      });
      expect(i4ListRes.statusCode, i4ListRes.body).toBe(200);
      const i4Perspectives = (
        i4ListRes.json() as {
          perspectives: Array<{
            transactionId: string;
            cashflowMinor: string;
            ownStandardMinor: string;
            receivableMinor: string;
          }>;
        }
      ).perspectives.filter((p) => p.transactionId === seeded.i4MixedTx);
      expect(i4Perspectives).toHaveLength(1);
      expect(i4Perspectives[0]!.cashflowMinor).toBe("-10000");
      expect(i4Perspectives[0]!.receivableMinor).toBe("4000");
      expect(i4Perspectives[0]!.ownStandardMinor).toBe("6000"); // NEVER 12000!

      // ---- I5 (HTTP): Identical allocations across permuted participant request orders ----
      const i5ResA = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.i5TxA,
          splitMode: "equal",
          includeOwnShare: false,
          participants: [
            { partyAlias: "Ala" },
            { partyAlias: "Bartek" },
            { partyAlias: "Celina" },
          ],
        },
      });
      expect(i5ResA.statusCode, i5ResA.body).toBe(201);
      const i5ResB = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.i5TxB,
          splitMode: "equal",
          includeOwnShare: false,
          participants: [
            { partyAlias: "Celina" },
            { partyAlias: "Ala" },
            { partyAlias: "Bartek" },
          ],
        },
      });
      expect(i5ResB.statusCode, i5ResB.body).toBe(201);
      const claimsA = new Map(
        (
          i5ResA.json() as {
            claims: Array<{ partyAlias: string; principalMinor: string }>;
          }
        ).claims.map((c) => [c.partyAlias, c.principalMinor]),
      );
      const claimsB = new Map(
        (
          i5ResB.json() as {
            claims: Array<{ partyAlias: string; principalMinor: string }>;
          }
        ).claims.map((c) => [c.partyAlias, c.principalMinor]),
      );
      expect(claimsB.get("Ala")).toBe(claimsA.get("Ala"));
      expect(claimsB.get("Bartek")).toBe(claimsA.get("Bartek"));
      expect(claimsB.get("Celina")).toBe(claimsA.get("Celina"));

      // ---- I9: Concurrent inline alias creation in opposite orders succeeds cleanly with 0 duplicates/errors ----
      const [conc1, conc2] = await Promise.all([
        app.inject({
          method: "POST",
          url: "/api/v1/personal-loans",
          headers: mutatingHeaders(user),
          payload: {
            kind: "expense",
            transactionId: seeded.i9Tx1,
            splitMode: "equal",
            includeOwnShare: false,
            participants: [{ partyAlias: "ZofiaConc" }, { partyAlias: "AdamConc" }],
          },
        }),
        app.inject({
          method: "POST",
          url: "/api/v1/personal-loans",
          headers: mutatingHeaders(user),
          payload: {
            kind: "expense",
            transactionId: seeded.i9Tx2,
            splitMode: "equal",
            includeOwnShare: false,
            participants: [{ partyAlias: "AdamConc" }, { partyAlias: "ZofiaConc" }],
          },
        }),
      ]);
      expect(conc1.statusCode, conc1.body).toBe(201);
      expect(conc2.statusCode, conc2.body).toBe(201);

      const concPartyRows = await withScope(
        user.ctx,
        (tx) =>
          tx.client.query<{ alias: string }>(
            `SELECT alias FROM public.local_parties
             WHERE alias IN ('AdamConc', 'ZofiaConc')
             ORDER BY alias ASC`,
          ),
        { pool: appPool },
      );
      expect(concPartyRows.rows.map((r) => r.alias)).toEqual([
        "AdamConc",
        "ZofiaConc",
      ]);

      // ---- I10: UI private alias scope isolation static guards ----
      const repoRoot = path.resolve(import.meta.dirname, "../..");
      const quickEntrySrc = await fs.readFile(
        path.join(repoRoot, "apps/web/src/features/QuickEntry.tsx"),
        "utf8",
      );
      const personalLoansSrc = await fs.readFile(
        path.join(repoRoot, "apps/web/src/features/PersonalLoans.tsx"),
        "utf8",
      );
      expect(quickEntrySrc).toContain("prevAccountScopeIdRef");
      expect(quickEntrySrc).toContain('setPersonalLoanAlias("")');
      expect(personalLoansSrc).toContain("scopedParties");
      expect(personalLoansSrc).toContain("p.visibility === visibility");
      expect(personalLoansSrc).toContain("activeFormScopeKey");
      expect(personalLoansSrc).toContain("prevFormScopeKeyRef");
      expect(personalLoansSrc).toContain("resetParticipantDrafts");
      expect(personalLoansSrc).toContain("handleSelectedTxChange");
      expect(personalLoansSrc).toContain("handleVisibilityChange");
    } finally {
      await app.close();
    }
  }, 120_000);

  it("round-2 I2 & NEW-I1 regressions: neutralized split stays in proportional project-exclusion denominator (typicalSpend + forecast) and mixed-sign split perspectives keep directional outflow totals", async () => {
    // Pure unit verification for NEW-I1 mixed-sign split transaction (-100 net split into -300 expense / +200 borrowed)
    const mixedUnit = computePersonalExpensePerspectives({
      cashflowMinor: -100n,
      outflowTotalMinor: 300n,
      inflowTotalMinor: 200n,
      claims: [
        { kind: "expense", principalMinor: 100n, ownMinor: 200n },
        { kind: "borrowed", principalMinor: 200n, ownMinor: 0n },
      ],
    });
    expect(mixedUnit.cashflowMinor).toBe(-100n);
    expect(mixedUnit.ownStandardMinor).toBe(200n);
    expect(mixedUnit.ownCautiousMinor).toBe(300n);
    expect(mixedUnit.receivableMinor).toBe(100n);
    expect(mixedUnit.payableMinor).toBe(200n);
    expect(mixedUnit.incomeMinor).toBe(0n);

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });
    await app.ready();

    try {
      const user = await signUpUser(app, "r2-i2-newi1");
      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(user),
        payload: {
          enabledModules: ["personal_loans", "projects", "subscriptions_cards"],
        },
      });
      expect(modRes.statusCode, modRes.body).toBe(200);

      const seeded = await withScope(
        user.ctx,
        async (tx) => {
          const accRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'R2 Bank', 'checking', 'PLN', 200000, '2026-01-01')
             RETURNING id`,
            [user.ctx.workspace_id, user.privateScopeId, user.ctx.user_id],
          );
          const accId = accRes.rows[0]!.id;

          const catRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Ogólne', 'expense')
             RETURNING id`,
            [user.ctx.workspace_id, user.privateScopeId, user.ctx.user_id],
          );
          const catId = catRes.rows[0]!.id;

          // I2: -10000 tx in 2026-07 split into -4000 (100% receivable -> neutralized to 0) / -6000 (own)
          const i2SplitTx = await post(
            tx,
            accId,
            {
              booked: "2026-07-10",
              occurred: "2026-07-10",
              amount: { minor: -10000n, currency: "PLN" },
              payee: "SplitHotel",
              title: "Hotel split",
              sourceId: null,
            },
            identityPlnQuote("2026-07-10"),
          );
          await split(tx, i2SplitTx, [
            { category: catId, minor: -4000n, note: "Friend room" },
            { category: catId, minor: -6000n, note: "Own room" },
          ]);
          const i2Splits = await tx.client.query<{ id: string; amount_minor: string }>(
            `SELECT id, amount_minor::text AS amount_minor
             FROM public.splits
             WHERE transaction_id = $1::uuid
             ORDER BY position ASC`,
            [i2SplitTx],
          );
          const i2ReceivableSplitId = i2Splits.rows[0]!.id;

          // NEW-I1: -100 tx in 2026-08 split into -300 (expense) / +200 (borrowed)
          const mixedSignTx = await post(
            tx,
            accId,
            {
              booked: "2026-08-05",
              occurred: "2026-08-05",
              amount: { minor: -100n, currency: "PLN" },
              payee: "MixedSplit",
              title: "Mixed sign split",
              sourceId: null,
            },
            identityPlnQuote("2026-08-05"),
          );
          await split(tx, mixedSignTx, [
            { category: catId, minor: -300n, note: "Expense leg" },
            { category: catId, minor: 200n, note: "Borrowed leg" },
          ]);
          const mixedSplits = await tx.client.query<{ id: string; amount_minor: string }>(
            `SELECT id, amount_minor::text AS amount_minor
             FROM public.splits
             WHERE transaction_id = $1::uuid
             ORDER BY position ASC`,
            [mixedSignTx],
          );

          return {
            i2SplitTx,
            i2ReceivableSplitId,
            mixedSignTx,
            mixedNegSplitId: mixedSplits.rows[0]!.id,
            mixedPosSplitId: mixedSplits.rows[1]!.id,
          };
        },
        { pool: appPool },
      );

      // ---- I2: 4000 receivable on -4000 split + 5000 whole-tx excluded project -> 3000 typical spend & forecast deduction ----
      const i2ClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.i2SplitTx,
          splitId: seeded.i2ReceivableSplitId,
          partyAlias: "KamilSplit",
          principalMinor: "4000",
          ownMinor: "0",
        },
      });
      expect(i2ClaimRes.statusCode, i2ClaimRes.body).toBe(201);

      const i2ProjRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: mutatingHeaders(user),
        payload: {
          visibility: "private",
          name: "I2 Split Denom Project",
          currency: "PLN",
          budgetMinor: "50000",
          excludeTypical: true,
        },
      });
      expect(i2ProjRes.statusCode, i2ProjRes.body).toBe(201);
      const i2ProjId = (i2ProjRes.json() as { project: { id: string } }).project.id;

      const i2PartRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${i2ProjId}/parts`,
        headers: mutatingHeaders(user),
        payload: {
          partKind: "expense",
          transactionId: seeded.i2SplitTx,
          minor: "5000",
        },
      });
      expect(i2PartRes.statusCode, i2PartRes.body).toBe(201);

      const i2Results = await withScope(
        user.ctx,
        async (tx) => {
          const withProj = await typicalSpend(
            tx,
            "mine",
            { from: "2026-07-01", to: "2026-08-01" },
            true,
          );
          const withoutProj = await typicalSpend(
            tx,
            "mine",
            { from: "2026-07-01", to: "2026-08-01" },
            false,
          );
          const fc = await computeForecast(tx, {
            view: "mine",
            months: 3,
            asOf: "2026-08-01",
            excludeTypicalProjects: true,
          });
          return { withProj, withoutProj, fc };
        },
        { pool: appPool },
      );

      expect(i2Results.withProj.value).toBe(6000n);
      expect(i2Results.withoutProj.value).toBe(3000n); // NOT 1000n!
      expect(i2Results.fc.historyBasis.excludedProjectExpenseMinor).toBe("3000");
      expect(i2Results.fc.historyBasis.totalVariableExpenseMinor).toBe("3000"); // NOT 1000!

      // ---- NEW-I1: -100 tx split into -300 (100 expense receivable) / +200 (200 borrowed) ----
      const expLegRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.mixedSignTx,
          splitId: seeded.mixedNegSplitId,
          partyAlias: "AlaMixed",
          principalMinor: "100",
          ownMinor: "200",
        },
      });
      expect(expLegRes.statusCode, expLegRes.body).toBe(201);

      const borLegRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "borrowed",
          transactionId: seeded.mixedSignTx,
          splitId: seeded.mixedPosSplitId,
          partyAlias: "OlaMixed",
          principalMinor: "200",
        },
      });
      expect(borLegRes.statusCode, borLegRes.body).toBe(201);

      const listRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-loans?view=mine",
        headers: {
          cookie: user.jar.header(),
          "x-workspace-id": user.workspaceId,
        },
      });
      expect(listRes.statusCode, listRes.body).toBe(200);
      const mixedPersp = (
        listRes.json() as {
          perspectives: Array<{
            transactionId: string;
            cashflowMinor: string;
            ownStandardMinor: string;
            ownCautiousMinor: string;
            receivableMinor: string;
            payableMinor: string;
            incomeMinor: string;
          }>;
        }
      ).perspectives.filter((p) => p.transactionId === seeded.mixedSignTx);
      expect(mixedPersp).toHaveLength(1);
      expect(mixedPersp[0]!.cashflowMinor).toBe("-100");
      expect(mixedPersp[0]!.ownStandardMinor).toBe("200");
      expect(mixedPersp[0]!.ownCautiousMinor).toBe("300");
      expect(mixedPersp[0]!.receivableMinor).toBe("100");
      expect(mixedPersp[0]!.payableMinor).toBe("200");
      expect(mixedPersp[0]!.incomeMinor).toBe("0");
    } finally {
      await app.close();
    }
  }, 60_000);
});
