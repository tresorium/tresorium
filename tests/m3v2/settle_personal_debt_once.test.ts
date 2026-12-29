import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import {
  createDiskStorageBackend,
  put,
} from "../../apps/api/src/documents/store.js";
import {
  EXPORTABLE_TABLES,
  exportAll,
  replayWealthDaysFromExport,
} from "../../apps/api/src/export.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  type Settlement,
  settleClaims,
} from "../../apps/api/src/loanSettlements.js";
import {
  planRestore,
  RESTORE_SECTIONS,
  restoreArchive,
} from "../../apps/api/src/restore.js";
import { blockers } from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { voidTransaction } from "../../apps/api/src/transactions.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  buildOpenApiDocument,
  serializeOpenApiDocument,
} from "../../packages/contracts/src/index.js";
import {
  balance,
  type ClaimBalance,
  ConflictError,
  type Ctx,
  type DailyWealthPoint,
  evaluateBudgets,
  getPersonalSettlements,
  post,
  type Quote,
  reconstructDailyNetWorth,
  report,
  type Scope,
  typicalSpend,
  ValidationError,
  yearlyBreakdown,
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

async function readZipEntries(
  zipBytes: Uint8Array,
): Promise<Map<string, Uint8Array>> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    const map = new Map<string, Uint8Array>();
    for (const entry of entries) {
      if (entry.directory || !entry.getData) continue;
      const data = await entry.getData(new Uint8ArrayWriter());
      map.set(entry.filename, data);
    }
    return map;
  } finally {
    await reader.close();
  }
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

function eurToPln4Quote(day: string): Quote {
  return {
    instrument: "EUR/PLN",
    currency: "PLN",
    value: { n: 4n, d: 1n },
    at: `${day}T12:00:00.000Z`,
    source: "nbp:a",
    basis: "fixing",
  };
}

describe("M3v2-24 · Settle personal debt once (repayments, FX, surplus, cash, offset, write-off, net worth, M2 share)", () => {
  const ORIGIN = "http://localhost:3524";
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
    expect(appliedVersions).toContain(45);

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
    privateScope: Scope;
  }> {
    const email = `settle-loan-${label}-${crypto.randomBytes(4).toString("hex")}@example.test`;
    const password = "StrongPassword!2026#LoanSettlements";
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "user-agent": `TresoriumLoanSettlementsTest/${label}`,
      },
      payload: { email, password, name: `LoanSettlement User ${label}` },
    });
    expect(signUpRes.statusCode, signUpRes.body).toBe(200);
    jar.absorb(extractSetCookies(signUpRes.headers));
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [userId],
    );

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
      privateScope: {
        workspace_id: workspaceId,
        scope_id: privateScopeId,
        owner_user_id: userId,
        visibility: "private",
      },
    };
  }

  function mutatingHeaders(
    user: { jar: CookieJar; csrfToken: string; workspaceId: string },
    workspaceIdOverride?: string,
  ): Record<string, string> {
    return {
      origin: ORIGIN,
      cookie: user.jar.header(),
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceIdOverride ?? user.workspaceId,
      "idempotency-key": `idem-${crypto.randomUUID()}`,
      "content-type": "application/json",
    };
  }

  it("reconstructs daily net worth accurately: lend 50000n & borrow 50000n have 0n net-worth delta, write-off 3000n drops net worth by -3000n, overdue valuation applies without lookahead", () => {
    const accId = crypto.randomUUID();
    const lentClaimId = crypto.randomUUID();
    const borrowedClaimId = crypto.randomUUID();

    const points: DailyWealthPoint[] = reconstructDailyNetWorth({
      from: "2026-06-01",
      to: "2026-06-06",
      baseCurrency: "PLN",
      accounts: [
        {
          id: accId,
          currency: "PLN",
          openingBalanceMinor: 100000n,
          openingBalanceOn: "2026-06-01",
        },
      ],
      transactions: [
        // Day 2: lend 50000n
        {
          id: crypto.randomUUID(),
          accountId: accId,
          bookedOn: "2026-06-02",
          amountMinor: -50000n,
        },
        // Day 3: borrow 50000n
        {
          id: crypto.randomUUID(),
          accountId: accId,
          bookedOn: "2026-06-03",
          amountMinor: 50000n,
        },
      ],
      personalClaims: [
        {
          id: lentClaimId,
          kind: "lent",
          currency: "PLN",
          principalMinor: 50000n,
          occurredOn: "2026-06-02",
          dueOn: "2026-06-04",
          settlements: [
            // Day 4: write-off 3000n (no cashflow)
            {
              id: crypto.randomUUID(),
              settledOn: "2026-06-04",
              settledClaimMinor: 3000n,
            },
          ],
          valuations: [
            // Day 6 (overdue > dueOn 2026-06-04): recoverable estimated at 20000n
            {
              id: crypto.randomUUID(),
              asOf: "2026-06-06",
              recoverableMinor: 20000n,
            },
          ],
        },
        {
          id: borrowedClaimId,
          kind: "borrowed",
          currency: "PLN",
          principalMinor: 50000n,
          occurredOn: "2026-06-03",
          dueOn: null,
        },
      ],
    });

    const byDay = new Map(points.map((p) => [p.day, p]));
    // Day 1: baseline 100000n
    expect(byDay.get("2026-06-01")!.total).toBe(100000n);
    expect(byDay.get("2026-06-01")!.receivables).toBe(0n);
    expect(byDay.get("2026-06-01")!.payables).toBe(0n);

    // Day 2: lent 50000n -> cash 50000n, receivables 50000n, total 100000n (delta 0n!)
    const d2 = byDay.get("2026-06-02")!;
    expect(d2.cash).toBe(50000n);
    expect(d2.receivables).toBe(50000n);
    expect(d2.payables).toBe(0n);
    expect(d2.total).toBe(100000n);

    // Day 3: borrowed 50000n -> cash 100000n, receivables 50000n, payables +50000n, liabilities 50000n, total 100000n (delta 0n!)
    const d3 = byDay.get("2026-06-03")!;
    expect(d3.cash).toBe(100000n);
    expect(d3.receivables).toBe(50000n);
    expect(d3.payables).toBe(50000n);
    expect(d3.liabilities).toBe(50000n);
    expect(d3.total).toBe(100000n);

    // Day 4: write-off 3000n -> receivables 47000n, cash unchanged 100000n, total 97000n (-3000n loss!)
    const d4 = byDay.get("2026-06-04")!;
    expect(d4.cash).toBe(100000n);
    expect(d4.receivables).toBe(47000n);
    expect(d4.total).toBe(97000n);

    // Day 5 (overdue, no valuation yet <= 2026-06-05 -> zero lookahead, falls back to open 47000n)
    const d5 = byDay.get("2026-06-05")!;
    expect(d5.receivables).toBe(47000n);
    expect(d5.total).toBe(97000n);

    // Day 6 (overdue, valuation asOf 2026-06-06 = 20000n -> receivables 20000n, total 70000n)
    const d6 = byDay.get("2026-06-06")!;
    expect(d6.receivables).toBe(20000n);
    expect(d6.total).toBe(70000n);
  });

  it("enforces full end-to-end settlement flows: 20000n->10000n->0n with income=0n, 2500n EUR @ 4 -> 10000n PLN, 1gr overpayment 409 & explicit decision, multi-claim single transfer, cash via single post, offset without cashflow, write-off cost & net-worth loss, overdue valuation, M2 share isolation, rollback/void blockers after disabling, export/replay/restore & legacy v1 archive, OpenAPI/i18n parity", async () => {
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
      const userRestore = await signUpUser(app, "restore");

      // Enable personal_loans + investments_net_worth for userA
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(userA),
        payload: {
          enabledModules: ["personal_loans", "investments_net_worth"],
        },
      });
      expect(enableRes.statusCode, enableRes.body).toBe(200);

      // Seed checking PLN, EUR, cash PLN accounts + expense categories + posted transactions
      const seed = await withScope(
        userA.ctx,
        async (tx) => {
          const plnAccRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Main PLN', 'checking', 'PLN', 100000, '2026-06-01')
             RETURNING id`,
            [userA.workspaceId, userA.privateScopeId, userA.userId],
          );
          const plnAccId = plnAccRes.rows[0]!.id;

          const eurAccRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Euro Account', 'checking', 'EUR', 0, '2026-06-01')
             RETURNING id`,
            [userA.workspaceId, userA.privateScopeId, userA.userId],
          );
          const eurAccId = eurAccRes.rows[0]!.id;

          const cashAccRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Wallet Cash', 'cash', 'PLN', 5000, '2026-06-01')
             RETURNING id`,
            [userA.workspaceId, userA.privateScopeId, userA.userId],
          );
          const cashAccId = cashAccRes.rows[0]!.id;

          const diningCatRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Dining', 'expense')
             RETURNING id`,
            [userA.workspaceId, userA.privateScopeId, userA.userId],
          );
          const diningCatId = diningCatRes.rows[0]!.id;

          const lossCatRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Bad Debt Write-off', 'expense')
             RETURNING id`,
            [userA.workspaceId, userA.privateScopeId, userA.userId],
          );
          const lossCatId = lossCatRes.rows[0]!.id;

          // Dinner -30000n on 2026-06-02 (own 10000n + receivable 20000n)
          const dinnerTxId = await post(
            tx,
            plnAccId,
            {
              booked: "2026-06-02",
              occurred: "2026-06-02",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "Bistro",
              title: "Dinner for 3",
              sourceId: null,
            },
            identityPlnQuote("2026-06-02"),
            { categoryId: diningCatId },
          );

          // First repayment +10000n PLN on 2026-06-03
          const repay1TxId = await post(
            tx,
            plnAccId,
            {
              booked: "2026-06-03",
              occurred: "2026-06-03",
              amount: { minor: 10000n, currency: "PLN" },
              payee: "Ala",
              title: "Zwrot za kolacje 1",
              sourceId: null,
            },
            identityPlnQuote("2026-06-03"),
          );

          // Second repayment +2500n EUR on 2026-06-04 (at 4 PLN/EUR = 10000n PLN!)
          const repay2EurTxId = await post(
            tx,
            eurAccId,
            {
              booked: "2026-06-04",
              occurred: "2026-06-04",
              amount: { minor: 2500n, currency: "EUR" },
              payee: "Ala EUR",
              title: "Zwrot w EUR",
              sourceId: null,
            },
            eurToPln4Quote("2026-06-04"),
          );

          // Overpayment bank transfer +10001n PLN (+1 grosz over 10000n claim)
          const overpayTxId = await post(
            tx,
            plnAccId,
            {
              booked: "2026-06-05",
              occurred: "2026-06-05",
              amount: { minor: 10001n, currency: "PLN" },
              payee: "Overpayer",
              title: "Zwrot z nadplata 1gr",
              sourceId: null,
            },
            identityPlnQuote("2026-06-05"),
          );

          // Single transfer +15000n PLN that will settle TWO claims (7000n + 8000n)
          const multiClaimTxId = await post(
            tx,
            plnAccId,
            {
              booked: "2026-06-06",
              occurred: "2026-06-06",
              amount: { minor: 15000n, currency: "PLN" },
              payee: "Bundle Repay",
              title: "One transfer for two claims",
              sourceId: null,
            },
            identityPlnQuote("2026-06-06"),
          );

          // Lend 50000n on 2026-06-10
          const lent50kTxId = await post(
            tx,
            plnAccId,
            {
              booked: "2026-06-10",
              occurred: "2026-06-10",
              amount: { minor: -50000n, currency: "PLN" },
              payee: "Kamil",
              title: "Pożyczka udzielona 500 zł",
              sourceId: null,
            },
            identityPlnQuote("2026-06-10"),
          );

          // Borrow 50000n on 2026-06-11
          const borrowed50kTxId = await post(
            tx,
            plnAccId,
            {
              booked: "2026-06-11",
              occurred: "2026-06-11",
              amount: { minor: 50000n, currency: "PLN" },
              payee: "Marek",
              title: "Pożyczka otrzymana 500 zł",
              sourceId: null,
            },
            identityPlnQuote("2026-06-11"),
          );

          return {
            plnAccId,
            eurAccId,
            cashAccId,
            diningCatId,
            lossCatId,
            dinnerTxId,
            repay1TxId,
            repay2EurTxId,
            overpayTxId,
            multiClaimTxId,
            lent50kTxId,
            borrowed50kTxId,
          };
        },
        { pool: appPool },
      );

      // ---------------------------------------------------------------------
      // 1. Dinner 20000n receivable -> 10000n after first PLN repayment -> 0n after 2500n EUR @ 4 repayment, income = 0n!
      // ---------------------------------------------------------------------
      const dinnerClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "expense",
          transactionId: seed.dinnerTxId,
          partyAlias: "Ala",
          principalMinor: "20000",
          ownMinor: "10000",
        },
      });
      expect(dinnerClaimRes.statusCode, dinnerClaimRes.body).toBe(201);
      const dinnerClaimId = (
        dinnerClaimRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      // Prime HTTP cashflow report cache BEFORE settlements (to verify cache invalidation!)
      const preCacheReportRes = await app.inject({
        method: "GET",
        url: "/api/v1/reports/cashflow?view=mine&from=2026-06-01&to=2026-06-05",
        headers: {
          cookie: userA.jar.header(),
          "x-workspace-id": userA.workspaceId,
        },
      });
      expect(preCacheReportRes.statusCode).toBe(200);
      // Before linking repay1 (10000n) and repay2 (10000n base), those unlinked inflows appeared as income (20000n)
      expect(
        BigInt(
          (preCacheReportRes.json() as { report: { income: string } }).report
            .income,
        ),
      ).toBe(20000n);

      // First repayment: +10000n PLN via settleClaims -> 20000n -> 10000n
      const balAfter1: ClaimBalance[] = await withScope(
        userA.ctx,
        async (tx) => {
          const entry: Settlement = {
            day: "2026-06-03",
            kind: "bank",
            claimId: dinnerClaimId,
            amount: { minor: 10000n, currency: "PLN" },
            transactionId: seed.repay1TxId,
            counterClaimId: null,
            fx: null,
          };
          return settleClaims(tx, [entry]);
        },
        { pool: appPool },
      );
      expect(balAfter1).toHaveLength(1);
      expect(balAfter1[0]!.id).toBe(dinnerClaimId);
      expect(balAfter1[0]!.open).toEqual({ minor: 10000n, currency: "PLN" });

      // Cautious report after first repayment: 30000n - 10000n repaid = 20000n!
      const cautiousAfter1 = await withScope(
        userA.ctx,
        (tx) =>
          report(tx, "mine", "2026-06-01", "2026-06-04", { cautious: true }),
        { pool: appPool },
      );
      expect(cautiousAfter1.expense).toBe(20000n);
      expect(cautiousAfter1.income).toBe(0n);

      // Second repayment: 2500n EUR @ 4 PLN/EUR covers remaining 10000n PLN -> 10000n -> 0n!
      const balAfter2: ClaimBalance[] = await withScope(
        userA.ctx,
        async (tx) => {
          const entry: Settlement = {
            day: "2026-06-04",
            kind: "bank",
            claimId: dinnerClaimId,
            amount: { minor: 2500n, currency: "EUR" },
            transactionId: seed.repay2EurTxId,
            counterClaimId: null,
            fx: eurToPln4Quote("2026-06-04"),
          };
          return settleClaims(tx, [entry]);
        },
        { pool: appPool },
      );
      expect(balAfter2[0]!.open).toEqual({ minor: 0n, currency: "PLN" });
      expect(balAfter2[0]!.recoverable).toEqual({ minor: 0n, currency: "PLN" });

      // Report over [2026-06-01, 2026-06-05): income MUST be 0n, own expense 10000n in BOTH standard and cautious views!
      const postCacheReportRes = await app.inject({
        method: "GET",
        url: "/api/v1/reports/cashflow?view=mine&from=2026-06-01&to=2026-06-05",
        headers: {
          cookie: userA.jar.header(),
          "x-workspace-id": userA.workspaceId,
        },
      });
      expect(postCacheReportRes.statusCode).toBe(200);
      const cachedRep = (
        postCacheReportRes.json() as {
          report: { income: string; expense: string };
        }
      ).report;
      expect(BigInt(cachedRep.income)).toBe(0n);
      expect(BigInt(cachedRep.expense)).toBe(10000n);

      const cautiousAfter2 = await withScope(
        userA.ctx,
        (tx) =>
          report(tx, "mine", "2026-06-01", "2026-06-05", { cautious: true }),
        { pool: appPool },
      );
      expect(cautiousAfter2.income).toBe(0n);
      expect(cautiousAfter2.expense).toBe(10000n);

      // ---------------------------------------------------------------------
      // 2. Overpayment by 1 grosz -> 409 OVERPAYMENT_REQUIRES_DECISION without decision;
      //    succeeds cleanly with explicit surplus decision!
      // ---------------------------------------------------------------------
      const overClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "Overpayer",
          principalMinor: "10000",
          currency: "PLN",
          occurredOn: "2026-06-04",
        },
      });
      expect(overClaimRes.statusCode, overClaimRes.body).toBe(201);
      const overClaimId = (
        overClaimRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      // Without explicit surplus decision: HTTP 409!
      const overpayBlockedHttp = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(userA),
        payload: {
          entries: [
            {
              day: "2026-06-05",
              kind: "bank",
              claimId: overClaimId,
              amountMinor: "10001",
              currency: "PLN",
              transactionId: seed.overpayTxId,
            },
          ],
        },
      });
      expect(overpayBlockedHttp.statusCode, overpayBlockedHttp.body).toBe(409);
      expect((overpayBlockedHttp.json() as { code: string }).code).toBe(
        "OVERPAYMENT_REQUIRES_DECISION",
      );

      // Direct domain call also throws ConflictError (409)
      await expect(
        withScope(
          userA.ctx,
          (tx) =>
            settleClaims(tx, [
              {
                day: "2026-06-05",
                kind: "bank",
                claimId: overClaimId,
                amount: { minor: 10001n, currency: "PLN" },
                transactionId: seed.overpayTxId,
                counterClaimId: null,
                fx: null,
              },
            ]),
          { pool: appPool },
        ),
      ).rejects.toBeInstanceOf(ConflictError);

      // With explicit surplusDecision: { action: "return" } -> settles 10000n AND creates 1n reverse payable claim!
      const overpayResolvedHttp = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(userA),
        payload: {
          entries: [
            {
              day: "2026-06-05",
              kind: "bank",
              claimId: overClaimId,
              amountMinor: "10001",
              currency: "PLN",
              transactionId: seed.overpayTxId,
              surplusDecision: { action: "return" },
            },
          ],
        },
      });
      expect(overpayResolvedHttp.statusCode, overpayResolvedHttp.body).toBe(201);
      const overpayBody = overpayResolvedHttp.json() as {
        balances: Array<{ id: string; open: { minor: string } }>;
        createdSurplusClaimIds: string[];
      };
      expect(
        overpayBody.balances.find((b) => b.id === overClaimId)?.open.minor,
      ).toBe("0");
      expect(overpayBody.createdSurplusClaimIds).toHaveLength(1);

      // Ordinary income on 2026-06-05 is STILL 0n because 10000n settled the claim and 1n became a returnable payable!
      const overpayDayRep = await withScope(
        userA.ctx,
        (tx) => report(tx, "mine", "2026-06-05", "2026-06-06"),
        { pool: appPool },
      );
      expect(overpayDayRep.income).toBe(0n);

      // ---------------------------------------------------------------------
      // 3. One bank transfer settling multiple claims (7000n + 8000n = 15000n)
      // ---------------------------------------------------------------------
      const multi1Res = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "BundleFriend1",
          principalMinor: "7000",
          currency: "PLN",
          occurredOn: "2026-06-05",
        },
      });
      const multi2Res = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "BundleFriend2",
          principalMinor: "8000",
          currency: "PLN",
          occurredOn: "2026-06-05",
        },
      });
      const multi1Id = (multi1Res.json() as { claims: Array<{ id: string }> })
        .claims[0]!.id;
      const multi2Id = (multi2Res.json() as { claims: Array<{ id: string }> })
        .claims[0]!.id;

      const multiSettleRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(userA),
        payload: {
          entries: [
            {
              day: "2026-06-06",
              kind: "bank",
              claimId: multi1Id,
              amountMinor: "7000",
              currency: "PLN",
              transactionId: seed.multiClaimTxId,
            },
            {
              day: "2026-06-06",
              kind: "bank",
              claimId: multi2Id,
              amountMinor: "8000",
              currency: "PLN",
              transactionId: seed.multiClaimTxId,
            },
          ],
        },
      });
      expect(multiSettleRes.statusCode, multiSettleRes.body).toBe(201);
      const multiBalances = (
        multiSettleRes.json() as {
          balances: Array<{ id: string; open: { minor: string } }>;
        }
      ).balances;
      expect(multiBalances.find((b) => b.id === multi1Id)?.open.minor).toBe("0");
      expect(multiBalances.find((b) => b.id === multi2Id)?.open.minor).toBe("0");

      // ---------------------------------------------------------------------
      // 4. Cash settlement via single post(...)
      // ---------------------------------------------------------------------
      const cashClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "CashFriend",
          principalMinor: "4500",
          currency: "PLN",
          occurredOn: "2026-06-06",
        },
      });
      const cashClaimId = (
        cashClaimRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      const cashSettleRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(userA),
        payload: {
          entries: [
            {
              day: "2026-06-07",
              kind: "cash",
              claimId: cashClaimId,
              amountMinor: "4500",
              currency: "PLN",
              cashAccountId: seed.cashAccId,
            },
          ],
        },
      });
      expect(cashSettleRes.statusCode, cashSettleRes.body).toBe(201);
      const cashSettleBody = cashSettleRes.json() as {
        createdCashTransactionId: string | null;
        balances: Array<{ id: string; open: { minor: string } }>;
      };
      expect(cashSettleBody.createdCashTransactionId).toBeTruthy();
      expect(
        cashSettleBody.balances.find((b) => b.id === cashClaimId)?.open.minor,
      ).toBe("0");

      // Wallet Cash balance rose from 5000n -> 9500n via ONE posted tx, and income on 2026-06-07 is 0n!
      const cashBalAndRep = await withScope(
        userA.ctx,
        async (tx) => {
          const bal = await balance(tx, seed.cashAccId, "2026-06-07");
          const rep = await report(tx, "mine", "2026-06-07", "2026-06-08");
          return { bal, rep };
        },
        { pool: appPool },
      );
      expect(cashBalAndRep.bal.minor).toBe(9500n);
      expect(cashBalAndRep.rep.income).toBe(0n);

      // ---------------------------------------------------------------------
      // 5. Mutual offset without cashflow
      // ---------------------------------------------------------------------
      const offsetRecRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "MutualPeer",
          principalMinor: "12000",
          currency: "PLN",
          occurredOn: "2026-06-08",
        },
      });
      const offsetPayRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          visibility: "private",
          kind: "borrowed",
          partyAlias: "MutualPeer",
          principalMinor: "8000",
          currency: "PLN",
          occurredOn: "2026-06-08",
        },
      });
      const offsetRecId = (
        offsetRecRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;
      const offsetPayId = (
        offsetPayRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      const txCountBeforeOffset = await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.transactions WHERE workspace_id = $1::uuid`,
        [userA.workspaceId],
      );

      const offsetRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(userA),
        payload: {
          entries: [
            {
              day: "2026-06-09",
              kind: "offset",
              claimId: offsetRecId,
              counterClaimId: offsetPayId,
              amountMinor: "8000",
              currency: "PLN",
            },
          ],
        },
      });
      expect(offsetRes.statusCode, offsetRes.body).toBe(201);
      const offsetBalances = (
        offsetRes.json() as {
          balances: Array<{ id: string; open: { minor: string } }>;
        }
      ).balances;
      expect(offsetBalances.find((b) => b.id === offsetRecId)?.open.minor).toBe(
        "4000",
      );
      expect(offsetBalances.find((b) => b.id === offsetPayId)?.open.minor).toBe(
        "0",
      );

      // Zero new bank/cash transactions created for offset!
      const txCountAfterOffset = await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.transactions WHERE workspace_id = $1::uuid`,
        [userA.workspaceId],
      );
      expect(txCountAfterOffset.rows[0]!.cnt).toBe(
        txCountBeforeOffset.rows[0]!.cnt,
      );

      // ---------------------------------------------------------------------
      // 6. Net worth with 50000n lent (delta 0n), 50000n borrowed (delta 0n),
      //    write-off 3000n (delta -3000n + dated expense), and overdue valuation!
      // ---------------------------------------------------------------------
      const lent50kRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "lent",
          partyAlias: "Kamil",
          principalMinor: "50000",
          transactionId: seed.lent50kTxId,
          dueOn: "2026-06-13",
        },
      });
      expect(lent50kRes.statusCode, lent50kRes.body).toBe(201);
      const lent50kClaimId = (
        lent50kRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      const borrowed50kRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(userA),
        payload: {
          kind: "borrowed",
          partyAlias: "Marek",
          principalMinor: "50000",
          transactionId: seed.borrowed50kTxId,
        },
      });
      expect(borrowed50kRes.statusCode, borrowed50kRes.body).toBe(201);

      // Write-off 3000n on 2026-06-12 into Bad Debt Write-off category (zero cashflow!)
      const writeOffRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(userA),
        payload: {
          entries: [
            {
              day: "2026-06-12",
              kind: "write_off",
              claimId: lent50kClaimId,
              amountMinor: "3000",
              currency: "PLN",
              categoryId: seed.lossCatId,
              note: "Częściowe umorzenie",
            },
          ],
        },
      });
      expect(writeOffRes.statusCode, writeOffRes.body).toBe(201);

      // Verify write-off appears as dated economic expense on 2026-06-12 (3000n) in report() and typicalSpend()!
      const writeOffCheck = await withScope(
        userA.ctx,
        async (tx) => {
          const rep = await report(tx, "mine", "2026-06-12", "2026-06-13");
          const ts = await typicalSpend(
            tx,
            "mine",
            { from: "2026-06-12", to: "2026-06-13" },
            true,
          );
          return { rep, ts };
        },
        { pool: appPool },
      );
      expect(writeOffCheck.rep.expense).toBe(3000n);
      expect(writeOffCheck.rep.income).toBe(0n);
      expect(writeOffCheck.ts.value).toBe(3000n);

      // Record overdue recoverability valuation on 2026-06-15 (after due_on 2026-06-13): 30000n recoverable (out of 47000n open)
      const valRes = await app.inject({
        method: "POST",
        url: `/api/v1/personal-loans/${lent50kClaimId}/valuations`,
        headers: mutatingHeaders(userA),
        payload: {
          asOf: "2026-06-15",
          recoverableMinor: "30000",
          note: "Szacowana odzyskiwalność po terminie",
        },
      });
      expect(valRes.statusCode, valRes.body).toBe(201);
      const valBody = valRes.json() as {
        balance: { open: { minor: string }; recoverable: { minor: string } };
      };
      expect(valBody.balance.open.minor).toBe("47000");
      expect(valBody.balance.recoverable.minor).toBe("30000");

      // Run backfill + publish over 2026-06-09..2026-06-15 and inspect GET /api/v1/net-worth/history
      const runId = await backfill(
        userA.ctx,
        userA.privateScope,
        "2026-06-09",
        "2026-06-15",
        { pool: appPool },
      );
      await publish(runId, { ctx: userA.ctx, pool: appPool });

      const nwRes = await app.inject({
        method: "GET",
        url: "/api/v1/net-worth/history?view=mine&from=2026-06-09&to=2026-06-15",
        headers: {
          cookie: userA.jar.header(),
          "x-workspace-id": userA.workspaceId,
        },
      });
      expect(nwRes.statusCode, nwRes.body).toBe(200);
      const nwDays = (
        nwRes.json() as {
          days: Array<{
            day: string;
            cashMinor: string;
            receivablesMinor: string;
            payablesMinor: string;
            assetsMinor: string;
            liabilitiesMinor: string;
            totalMinor: string;
          }>;
        }
      ).days;
      const nwByDay = new Map(nwDays.map((d) => [d.day, d]));

      const d09 = nwByDay.get("2026-06-09")!;
      const d10 = nwByDay.get("2026-06-10")!;
      const d11 = nwByDay.get("2026-06-11")!;
      const d12 = nwByDay.get("2026-06-12")!;
      const d14 = nwByDay.get("2026-06-14")!;
      const d15 = nwByDay.get("2026-06-15")!;

      // Lend 50000n on 06-10: cash -50000, receivables +50000 -> total delta 0n!
      expect(BigInt(d10.cashMinor) - BigInt(d09.cashMinor)).toBe(-50000n);
      expect(BigInt(d10.receivablesMinor) - BigInt(d09.receivablesMinor)).toBe(
        50000n,
      );
      expect(BigInt(d10.totalMinor) - BigInt(d09.totalMinor)).toBe(0n);

      // Borrow 50000n on 06-11: cash +50000, payables +50000 -> total delta 0n!
      expect(BigInt(d11.cashMinor) - BigInt(d10.cashMinor)).toBe(50000n);
      expect(BigInt(d11.payablesMinor) - BigInt(d10.payablesMinor)).toBe(50000n);
      expect(BigInt(d11.liabilitiesMinor) - BigInt(d10.liabilitiesMinor)).toBe(
        50000n,
      );
      expect(BigInt(d11.totalMinor) - BigInt(d10.totalMinor)).toBe(0n);

      // Write-off 3000n on 06-12: cash delta 0n, receivables -3000n -> total delta -3000n!
      expect(BigInt(d12.cashMinor) - BigInt(d11.cashMinor)).toBe(0n);
      expect(BigInt(d12.receivablesMinor) - BigInt(d11.receivablesMinor)).toBe(
        -3000n,
      );
      expect(BigInt(d12.totalMinor) - BigInt(d11.totalMinor)).toBe(-3000n);

      // 06-14 (overdue, before valuation 06-15 -> still 47000n for lent50k) vs 06-15 (valuation 30000n -> -17000n)
      expect(BigInt(d15.receivablesMinor) - BigInt(d14.receivablesMinor)).toBe(
        -17000n,
      );
      expect(BigInt(d15.totalMinor) - BigInt(d14.totalMinor)).toBe(-17000n);

      // ---------------------------------------------------------------------
      // 7. Export -> Offline Replay -> Restore round-trip + legacy v1 archive compatibility
      // ---------------------------------------------------------------------
      expect(EXPORTABLE_TABLES.map((t) => t.tableName)).toEqual(
        expect.arrayContaining(["personal_settlements", "claim_valuations"]),
      );
      expect(RESTORE_SECTIONS.map((s) => s.tableName)).toEqual(
        expect.arrayContaining(["personal_settlements", "claim_valuations"]),
      );

      const exportZipBytes = await collectZipBytes(
        exportAll(userA.ctx, {
          view: "mine",
          pool: appPool,
          bootstrapDb: bootstrapPool,
          auditDb: auditPool,
          keyring,
        }),
      );
      const exportEntries = await readZipEntries(exportZipBytes);
      const replayed = replayWealthDaysFromExport(exportEntries, {
        view: "mine",
        from: "2026-06-09",
        to: "2026-06-15",
      });
      const replayedByDay = new Map(replayed.days.map((d) => [d.day, d]));
      for (const day of ["2026-06-09", "2026-06-10", "2026-06-11", "2026-06-12", "2026-06-15"]) {
        expect(replayedByDay.get(day)!.receivablesMinor).toBe(
          nwByDay.get(day)!.receivablesMinor,
        );
        expect(replayedByDay.get(day)!.payablesMinor).toBe(
          nwByDay.get(day)!.payablesMinor,
        );
        expect(replayedByDay.get(day)!.totalMinor).toBe(
          nwByDay.get(day)!.totalMinor,
        );
      }

      // Restore archive into fresh workspace userRestore
      const plan = await planRestore(userRestore.ctx, exportZipBytes, {
        pool: appPool,
      });
      expect(plan.counts.personal_settlements).toBeGreaterThanOrEqual(6);
      expect(plan.counts.claim_valuations).toBe(1);
      await withScope(
        userRestore.ctx,
        (tx) =>
          restoreArchive(tx, userRestore.ctx, exportZipBytes, plan.digest, {
            keyring,
          }),
        { pool: appPool },
      );

      const restoredCount = await withScope(
        userRestore.ctx,
        async (tx) => {
          const s = await tx.client.query<{ cnt: number }>(
            "SELECT COUNT(*)::int AS cnt FROM public.personal_settlements",
          );
          const v = await tx.client.query<{ cnt: number }>(
            "SELECT COUNT(*)::int AS cnt FROM public.claim_valuations",
          );
          const w = await tx.client.query<{
            day: string;
            receivables_minor: string;
            payables_minor: string;
            total_minor: string;
          }>(
            `SELECT day::text AS day,
                    receivables_minor::text AS receivables_minor,
                    payables_minor::text AS payables_minor,
                    total_minor::text AS total_minor
             FROM public.wealth_days
             WHERE day = '2026-06-15'`,
          );
          return {
            settlements: s.rows[0]!.cnt,
            valuations: v.rows[0]!.cnt,
            day15: w.rows[0],
          };
        },
        { pool: appPool },
      );
      expect(restoredCount.settlements).toBeGreaterThanOrEqual(6);
      expect(restoredCount.valuations).toBe(1);
      expect(restoredCount.day15?.receivables_minor).toBe(d15.receivablesMinor);
      expect(restoredCount.day15?.payables_minor).toBe(d15.payablesMinor);
      expect(restoredCount.day15?.total_minor).toBe(d15.totalMinor);

      // Legacy M3 v1 / Wave A archive compatibility: strip receivables_minor/payables_minor from wealth_days.json and omit personal_settlements/claim_valuations
      const legacyUser = await signUpUser(app, "legacy-restore");
      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(legacyUser),
        payload: { enabledModules: ["investments_net_worth"] },
      });
      await withScope(
        legacyUser.ctx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Legacy Checking', 'checking', 'PLN', 25000, '2026-06-01')`,
            [legacyUser.workspaceId, legacyUser.privateScopeId, legacyUser.userId],
          );
        },
        { pool: appPool },
      );
      const legacyRunId = await backfill(
        legacyUser.ctx,
        legacyUser.privateScope,
        "2026-06-01",
        "2026-06-02",
        { pool: appPool },
      );
      await publish(legacyRunId, { ctx: legacyUser.ctx, pool: appPool });

      const legacyExportBytes = await collectZipBytes(
        exportAll(legacyUser.ctx, {
          view: "mine",
          pool: appPool,
          bootstrapDb: bootstrapPool,
          auditDb: auditPool,
          keyring,
        }),
      );
      const legacyEntries = await readZipEntries(legacyExportBytes);
      const manifestRaw = JSON.parse(
        Buffer.from(legacyEntries.get("manifest.json")!).toString("utf8"),
      ) as {
        files: Array<{ path: string; sha256: string; bytes: number; rows: number }>;
      };

      // Strip receivables_minor & payables_minor from wealth_days.json to simulate a pre-045 archive
      const rawWealthDays = JSON.parse(
        Buffer.from(legacyEntries.get("wealth_days.json")!).toString("utf8"),
      ) as Array<Record<string, unknown>>;
      const strippedWealthDays = rawWealthDays.map((row) => {
        const copy = { ...row };
        delete copy.receivables_minor;
        delete copy.payables_minor;
        return copy;
      });
      const strippedWealthBytes = new Uint8Array(
        Buffer.from(JSON.stringify(strippedWealthDays), "utf8"),
      );
      const strippedWealthSha = crypto
        .createHash("sha256")
        .update(strippedWealthBytes)
        .digest("hex");
      legacyEntries.set("wealth_days.json", strippedWealthBytes);

      manifestRaw.files = manifestRaw.files
        .filter(
          (f) =>
            !f.path.startsWith("personal_settlements.") &&
            !f.path.startsWith("claim_valuations."),
        )
        .map((f) =>
          f.path === "wealth_days.json"
            ? {
                ...f,
                sha256: strippedWealthSha,
                bytes: strippedWealthBytes.byteLength,
              }
            : f,
        );
      legacyEntries.delete("personal_settlements.json");
      legacyEntries.delete("personal_settlements.csv");
      legacyEntries.delete("claim_valuations.json");
      legacyEntries.delete("claim_valuations.csv");
      legacyEntries.set(
        "manifest.json",
        new Uint8Array(Buffer.from(JSON.stringify(manifestRaw), "utf8")),
      );

      const legacyZipWriter = new ZipWriter(new Uint8ArrayWriter());
      for (const [fname, bytes] of legacyEntries.entries()) {
        await legacyZipWriter.add(fname, new Uint8ArrayReader(bytes));
      }
      const rebuiltLegacyZip = await legacyZipWriter.close();

      const legacyTarget = await signUpUser(app, "legacy-target");
      const legacyPlan = await planRestore(legacyTarget.ctx, rebuiltLegacyZip, {
        pool: appPool,
      });
      expect(legacyPlan.missing).toEqual(
        expect.arrayContaining([
          "section:personal_settlements",
          "section:claim_valuations",
        ]),
      );
      await withScope(
        legacyTarget.ctx,
        (tx) =>
          restoreArchive(
            tx,
            legacyTarget.ctx,
            rebuiltLegacyZip,
            legacyPlan.digest,
            {
              keyring,
            },
          ),
        { pool: appPool },
      );
      const legacyRestoredDays = await withScope(
        legacyTarget.ctx,
        async (tx) => {
          const r = await tx.client.query<{
            total_minor: string;
            receivables_minor: string;
            payables_minor: string;
          }>(
            `SELECT total_minor::text AS total_minor,
                    receivables_minor::text AS receivables_minor,
                    payables_minor::text AS payables_minor
             FROM public.wealth_days
             WHERE day = '2026-06-02'`,
          );
          return r.rows[0];
        },
        { pool: appPool },
      );
      expect(legacyRestoredDays).toEqual({
        total_minor: "25000",
        receivables_minor: "0",
        payables_minor: "0",
      });

      // ---------------------------------------------------------------------
      // 8. Unconditional rollback blockers & direct void guard AFTER disabling personal_loans!
      // ---------------------------------------------------------------------
      const disableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(userA),
        payload: { enabledModules: [] },
      });
      expect(disableRes.statusCode, disableRes.body).toBe(200);

      // Even after disabling personal_loans:
      // - income stays 0n on repayments!
      // - rollback blockers reports LINKED_PERSONAL_SETTLEMENT!
      // - direct voidTransaction fails 409 LINKED_PERSONAL_SETTLEMENT!
      await withScope(
        userA.ctx,
        async (tx) => {
          const repAfterDisable = await report(
            tx,
            "mine",
            "2026-06-01",
            "2026-06-05",
          );
          expect(repAfterDisable.income).toBe(0n);
          expect(repAfterDisable.expense).toBe(10000n);

          const blockerMap = await blockers(tx, [seed.repay1TxId]);
          expect(blockerMap.get(seed.repay1TxId)).toContain(
            "LINKED_PERSONAL_SETTLEMENT",
          );
        },
        { pool: appPool },
      );

      await expect(
        withScope(
          userA.ctx,
          (tx) =>
            voidTransaction(tx, seed.repay1TxId, { revision: "1" }, userA.ctx),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ code: "LINKED_PERSONAL_SETTLEMENT" });

      // ---------------------------------------------------------------------
      // 9. M2 Selective Sharing: publish ONLY confirmed portion without pseudonym or private history;
      //    workspace owner CANNOT read sharer's private source tx, local_parties, personal_loans, or personal_settlements!
      // ---------------------------------------------------------------------
      const ownerUser = await signUpUser(app, "hh-owner");
      const memberUser = await signUpUser(app, "hh-member");
      const hh = await createHouseholdWorkspace(
        ownerUser.userId,
        {
          name: "Family Share Test",
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
          country: "PL",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const hhWorkspaceId = hh.workspace.id;
      const inv = await invite(hh.ctx, memberUser.email, "member", {
        pool: appPool,
        auditDb: auditPool,
      });
      const accepted = await acceptInvite(memberUser.userId, inv, {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
      });
      const memberHhCtx: Ctx = {
        workspace_id: hhWorkspaceId,
        user_id: memberUser.userId,
        role: accepted.role,
      };
      const ownerHhCtx: Ctx = hh.ctx;

      // Enable personal_loans + household in the household workspace
      const enableHhRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(ownerUser, hhWorkspaceId),
        payload: { enabledModules: ["household", "personal_loans"] },
      });
      expect(enableHhRes.statusCode, enableHhRes.body).toBe(200);

      // Member B creates a private account, private dinner -30000n, secret pseudonym, and 2 private claims
      const memberPrivScopeRes = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.scopes
         WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid`,
        [hhWorkspaceId, memberUser.userId],
      );
      const memberPrivScopeId = memberPrivScopeRes.rows[0]!.id;

      const memberPrivateTxId = await withScope(
        memberHhCtx,
        async (tx) => {
          const acc = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Member Secret Bank', 'checking', 'PLN', 200000, '2026-06-01')
             RETURNING id`,
            [hhWorkspaceId, memberPrivScopeId, memberUser.userId],
          );
          return post(
            tx,
            acc.rows[0]!.id,
            {
              booked: "2026-06-20",
              occurred: "2026-06-20",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "Tajna Restauracja XYZ",
              title: "Prywatna kolacja służbowa",
              sourceId: null,
            },
            identityPlnQuote("2026-06-20"),
          );
        },
        { pool: appPool },
      );

      const memberClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(memberUser, hhWorkspaceId),
        payload: {
          kind: "expense",
          transactionId: memberPrivateTxId,
          partyAlias: "SekretnyPseudonimKuzyna",
          principalMinor: "10000",
          ownMinor: "20000",
          note: "Tajna historia rozliczeń z kuzynem",
        },
      });
      expect(memberClaimRes.statusCode, memberClaimRes.body).toBe(201);
      const memberClaimId = (
        memberClaimRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      // Member shares ONLY the confirmed 10000n portion via M2 POST /api/v1/personal-loans/:id/share
      const shareRes = await app.inject({
        method: "POST",
        url: `/api/v1/personal-loans/${memberClaimId}/share`,
        headers: mutatingHeaders(memberUser, hhWorkspaceId),
        payload: {
          label: "Rozliczenie kolacji — uzgodniona część",
          amountMinor: "10000",
        },
      });
      expect(shareRes.statusCode, shareRes.body).toBe(201);
      const shareBody = shareRes.json() as {
        shareId: string;
        settlement: Record<string, unknown>;
      };
      expect(shareBody.shareId).not.toBe(memberClaimId);
      expect(shareBody.shareId).not.toBe(memberPrivateTxId);

      // Owner A reads the shared settlement: ONLY exact 4 keys ["amount", "day", "id", "label"], confirmed portion -10000n, ZERO pseudonym/history!
      const ownerReadShare = await app.inject({
        method: "GET",
        url: `/api/v1/settlements/${shareBody.shareId}`,
        headers: {
          cookie: ownerUser.jar.header(),
          "x-workspace-id": hhWorkspaceId,
        },
      });
      expect(ownerReadShare.statusCode, ownerReadShare.body).toBe(200);
      const sharedView = (
        ownerReadShare.json() as { settlement: Record<string, unknown> }
      ).settlement;
      expect(Object.keys(sharedView).sort()).toEqual([
        "amount",
        "day",
        "id",
        "label",
      ]);
      expect(sharedView).toEqual({
        id: shareBody.shareId,
        day: "2026-06-20",
        amount: { minor: "-10000", currency: "PLN" },
        label: "Rozliczenie kolacji — uzgodniona część",
      });
      const serializedShare = JSON.stringify(sharedView);
      expect(serializedShare).not.toContain("SekretnyPseudonimKuzyna");
      expect(serializedShare).not.toContain("Tajna Restauracja XYZ");
      expect(serializedShare).not.toContain("Tajna historia");
      expect(serializedShare).not.toContain("30000");

      // Regression (Finding #1): Editing metadata on Member B's private -30000n tx and calling
      // preview/republish MUST preserve the sealed partial -10000n amount and custom label (NEVER leak -30000n!)
      const editPrivateTxRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/transactions/${memberPrivateTxId}`,
        headers: mutatingHeaders(memberUser, hhWorkspaceId),
        payload: {
          revision: "1",
          payee: "Nowa Tajna Restauracja XYZ",
          title: "Zmieniona prywatna kolacja służbowa",
        },
      });
      expect(editPrivateTxRes.statusCode, editPrivateTxRes.body).toBe(200);

      const previewRes = await app.inject({
        method: "POST",
        url: "/api/v1/settlements/preview",
        headers: mutatingHeaders(memberUser, hhWorkspaceId),
        payload: {
          transactionId: memberPrivateTxId,
        },
      });
      expect(previewRes.statusCode, previewRes.body).toBe(200);
      const previewBody = previewRes.json() as {
        preview: { amount: { minor: string; currency: string }; label: string };
      };
      expect(previewBody.preview.amount).toEqual({
        minor: "-10000",
        currency: "PLN",
      });
      expect(previewBody.preview.label).toBe(
        "Rozliczenie kolacji — uzgodniona część",
      );

      const republishRes = await app.inject({
        method: "POST",
        url: `/api/v1/settlements/${shareBody.shareId}/republish`,
        headers: mutatingHeaders(memberUser, hhWorkspaceId),
        payload: {},
      });
      expect(republishRes.statusCode, republishRes.body).toBe(200);

      const ownerReadAfterRepublish = await app.inject({
        method: "GET",
        url: `/api/v1/settlements/${shareBody.shareId}`,
        headers: {
          cookie: ownerUser.jar.header(),
          "x-workspace-id": hhWorkspaceId,
        },
      });
      expect(
        ownerReadAfterRepublish.statusCode,
        ownerReadAfterRepublish.body,
      ).toBe(200);
      const republishedView = (
        ownerReadAfterRepublish.json() as { settlement: Record<string, unknown> }
      ).settlement;
      expect(republishedView).toEqual({
        id: shareBody.shareId,
        day: "2026-06-20",
        amount: { minor: "-10000", currency: "PLN" },
        label: "Rozliczenie kolacji — uzgodniona część",
      });
      const serializedRepublished = JSON.stringify(republishedView);
      expect(serializedRepublished).not.toContain("30000");
      expect(serializedRepublished).not.toContain("Nowa Tajna Restauracja XYZ");
      expect(serializedRepublished).not.toContain("SekretnyPseudonimKuzyna");

      // Workspace owner CANNOT read Member B's private source transaction, local_parties, personal_loans, or settlement_source_links!
      const ownerTxProbe = await app.inject({
        method: "GET",
        url: `/api/v1/transactions?view=all&id=${memberPrivateTxId}`,
        headers: {
          cookie: ownerUser.jar.header(),
          "x-workspace-id": hhWorkspaceId,
        },
      });
      expect(ownerTxProbe.statusCode).toBe(200);
      expect(
        (ownerTxProbe.json() as { transactions: unknown[] }).transactions,
      ).toHaveLength(0);

      const ownerRlsProbe = await withScope(
        ownerHhCtx,
        async (tx) => {
          const txRows = await tx.client.query(
            "SELECT id FROM public.transactions WHERE id = $1::uuid",
            [memberPrivateTxId],
          );
          const partyRows = await tx.client.query(
            "SELECT id FROM public.local_parties WHERE alias = 'SekretnyPseudonimKuzyna'",
          );
          const loanRows = await tx.client.query(
            "SELECT id FROM public.personal_loans WHERE id = $1::uuid",
            [memberClaimId],
          );
          const linkRows = await tx.client.query(
            "SELECT id FROM public.settlement_source_links WHERE shared_settlement_id = $1::uuid",
            [shareBody.shareId],
          );
          return (
            txRows.rows.length +
            partyRows.rows.length +
            loanRows.rows.length +
            linkRows.rows.length
          );
        },
        { pool: appPool },
      );
      expect(ownerRlsProbe).toBe(0);

      // ---------------------------------------------------------------------
      // 10. OpenAPI & EN/PL locale parity
      // ---------------------------------------------------------------------
      await assertM3v2Namespaces();
      const [enNs, plNs] = await Promise.all([
        loadWebLocaleNamespaces("en"),
        loadWebLocaleNamespaces("pl"),
      ]);
      expect(
        (
          enNs.day0 as {
            day0: { rollback: { reasons: Record<string, string> } };
          }
        ).day0.rollback.reasons.LINKED_PERSONAL_SETTLEMENT,
      ).toBeTruthy();
      expect(
        (
          plNs.day0 as {
            day0: { rollback: { reasons: Record<string, string> } };
          }
        ).day0.rollback.reasons.LINKED_PERSONAL_SETTLEMENT,
      ).toBeTruthy();

      const committedOpenApi = await fs.readFile(
        path.resolve("packages/contracts/openapi.json"),
        "utf8",
      );
      const generatedOpenApi = serializeOpenApiDocument(buildOpenApiDocument());
      expect(committedOpenApi).toBe(generatedOpenApi);
      expect(committedOpenApi).toContain("/api/v1/personal-loans/settlements");
      expect(committedOpenApi).toContain("/api/v1/personal-loans/{id}/share");
      expect(committedOpenApi).toContain(
        "/api/v1/personal-loans/{id}/valuations",
      );

      // Suppress unused import lint if getPersonalSettlements checked below
      const finalBalances = await withScope(
        userA.ctx,
        (tx) => getPersonalSettlements(tx, "mine", "2026-06-15"),
        { pool: appPool },
      );
      expect(
        finalBalances.value?.find((b) => b.id === dinnerClaimId)?.open.minor,
      ).toBe(0n);
      expect(
        finalBalances.value?.find((b) => b.id === lent50kClaimId)?.recoverable
          .minor,
      ).toBe(30000n);
    } finally {
      await app.close();
    }
  }, 120_000);

  it("enforces review hardening invariants: borrowed recoverable=0, atomic auto-cash validation, write-off perspectives, offset/write_off conflict codes, uppercase UUIDs, and foreign-currency claim restore FX", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    try {
      const user = await signUpUser(app, "review-hardening");
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(user),
        payload: {
          enabledModules: ["personal_loans", "investments_net_worth"],
        },
      });
      expect(enableRes.statusCode, enableRes.body).toBe(200);

      // Seed checking + cash accounts and posted transactions for regression checks
      const seeded = await withScope(
        user.ctx,
        async (tx) => {
          const checkingAcc = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Hardening Checking', 'checking', 'PLN', 100000, '2026-07-01')
             RETURNING id`,
            [user.workspaceId, user.privateScopeId, user.userId],
          );
          const cashAcc = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Hardening Cash', 'cash', 'PLN', 20000, '2026-07-01')
             RETURNING id`,
            [user.workspaceId, user.privateScopeId, user.userId],
          );
          const checkingAccId = checkingAcc.rows[0]!.id;
          const cashAccId = cashAcc.rows[0]!.id;

          const repayBorrowedTxId = await post(
            tx,
            checkingAccId,
            {
              booked: "2026-07-02",
              occurred: "2026-07-02",
              amount: { minor: -4000n, currency: "PLN" },
              payee: "Borrowed Partial Repay",
              title: "Partial debt repayment",
              sourceId: null,
            },
            identityPlnQuote("2026-07-02"),
          );

          const dinnerTxId = await post(
            tx,
            checkingAccId,
            {
              booked: "2026-07-03",
              occurred: "2026-07-03",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "Write-off Perspective Dinner",
              title: "Dinner with friend",
              sourceId: null,
            },
            identityPlnQuote("2026-07-03"),
          );

          const dinnerPartRepayTxId = await post(
            tx,
            checkingAccId,
            {
              booked: "2026-07-04",
              occurred: "2026-07-04",
              amount: { minor: 5000n, currency: "PLN" },
              payee: "Friend Partial Repay",
              title: "Partial repayment",
              sourceId: null,
            },
            identityPlnQuote("2026-07-04"),
          );

          const upperCaseRepayTxId = await post(
            tx,
            checkingAccId,
            {
              booked: "2026-07-05",
              occurred: "2026-07-05",
              amount: { minor: 3000n, currency: "PLN" },
              payee: "Uppercase UUID Repay",
              title: "Mixed case repayment",
              sourceId: null,
            },
            identityPlnQuote("2026-07-05"),
          );

          return {
            checkingAccId,
            cashAccId,
            repayBorrowedTxId,
            dinnerTxId,
            dinnerPartRepayTxId,
            upperCaseRepayTxId,
          };
        },
        { pool: appPool },
      );

      // ---------------------------------------------------------------------
      // Finding #2: Partial repayment & offset of `borrowed` claim returns recoverable.minor === 0n
      // ---------------------------------------------------------------------
      const borrowedCreateRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          visibility: "private",
          kind: "borrowed",
          partyAlias: "LenderZ",
          principalMinor: "10000",
          currency: "PLN",
          occurredOn: "2026-07-01",
        },
      });
      expect(borrowedCreateRes.statusCode, borrowedCreateRes.body).toBe(201);
      const borrowedClaimId = (
        borrowedCreateRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      const lentForOffsetRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "LenderZ",
          principalMinor: "10000",
          currency: "PLN",
          occurredOn: "2026-07-01",
        },
      });
      expect(lentForOffsetRes.statusCode, lentForOffsetRes.body).toBe(201);
      const lentForOffsetId = (
        lentForOffsetRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      const partialBorrowedBalances = await withScope(
        user.ctx,
        (tx) =>
          settleClaims(tx, [
            {
              day: "2026-07-02",
              kind: "bank",
              claimId: borrowedClaimId,
              amount: { minor: 4000n, currency: "PLN" },
              transactionId: seeded.repayBorrowedTxId,
              counterClaimId: null,
              fx: null,
            },
          ]),
        { pool: appPool },
      );
      expect(partialBorrowedBalances).toHaveLength(1);
      expect(partialBorrowedBalances[0]!.open.minor).toBe(6000n);
      expect(partialBorrowedBalances[0]!.recoverable.minor).toBe(0n);

      const partialOffsetBalances = await withScope(
        user.ctx,
        (tx) =>
          settleClaims(tx, [
            {
              day: "2026-07-03",
              kind: "offset",
              claimId: lentForOffsetId,
              counterClaimId: borrowedClaimId,
              amount: { minor: 2000n, currency: "PLN" },
              transactionId: null,
              fx: null,
            },
          ]),
        { pool: appPool },
      );
      expect(
        partialOffsetBalances.find((b) => b.id === borrowedClaimId)?.open.minor,
      ).toBe(4000n);
      expect(
        partialOffsetBalances.find((b) => b.id === borrowedClaimId)?.recoverable
          .minor,
      ).toBe(0n);
      expect(
        partialOffsetBalances.find((b) => b.id === lentForOffsetId)?.open.minor,
      ).toBe(8000n);
      expect(
        partialOffsetBalances.find((b) => b.id === lentForOffsetId)?.recoverable
          .minor,
      ).toBe(8000n);

      // ---------------------------------------------------------------------
      // Finding #3: Auto-cash batch rejects cross-day entries (422) AND performs
      // ZERO ledger writes before validation fails inside a shared transaction!
      // ---------------------------------------------------------------------
      const cashClaimARes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "CashPeerA",
          principalMinor: "5000",
          currency: "PLN",
          occurredOn: "2026-07-01",
        },
      });
      const cashClaimBRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "CashPeerB",
          principalMinor: "5000",
          currency: "PLN",
          occurredOn: "2026-07-01",
        },
      });
      const cashClaimAId = (
        cashClaimARes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;
      const cashClaimBId = (
        cashClaimBRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      // 3a. Cross-day auto-cash batch rejected with INVALID_CASH_BATCH_DAY & zero tx posted
      const txCountBeforeCrossDay = await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.transactions WHERE workspace_id = $1::uuid`,
        [user.workspaceId],
      );
      await expect(
        withScope(
          user.ctx,
          (tx) =>
            settleClaims(tx, [
              {
                day: "2026-07-05",
                kind: "cash",
                claimId: cashClaimAId,
                amount: { minor: 2000n, currency: "PLN" },
                transactionId: null,
                counterClaimId: null,
                fx: null,
                cashAccountId: seeded.cashAccId,
              },
              {
                day: "2026-07-06",
                kind: "cash",
                claimId: cashClaimBId,
                amount: { minor: 2000n, currency: "PLN" },
                transactionId: null,
                counterClaimId: null,
                fx: null,
                cashAccountId: seeded.cashAccId,
              },
            ]),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({
        code: "INVALID_CASH_BATCH_DAY",
      });
      const txCountAfterCrossDay = await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.transactions WHERE workspace_id = $1::uuid`,
        [user.workspaceId],
      );
      expect(txCountAfterCrossDay.rows[0]!.cnt).toBe(
        txCountBeforeCrossDay.rows[0]!.cnt,
      );

      // 3b. Caught ConflictError inside a shared tx leaves ZERO orphaned cash tx!
      await withScope(
        user.ctx,
        async (tx) => {
          const beforeRes = await tx.client.query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM public.transactions`,
          );
          let caughtErr: unknown = null;
          try {
            await settleClaims(tx, [
              {
                day: "2026-07-05",
                kind: "cash",
                claimId: cashClaimAId,
                amount: { minor: 5001n, currency: "PLN" },
                transactionId: null,
                counterClaimId: null,
                fx: null,
                cashAccountId: seeded.cashAccId,
              },
            ]);
          } catch (err) {
            caughtErr = err;
          }
          expect(caughtErr).toBeInstanceOf(ConflictError);
          expect((caughtErr as ConflictError).code).toBe(
            "OVERPAYMENT_REQUIRES_DECISION",
          );
          const afterRes = await tx.client.query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM public.transactions`,
          );
          expect(afterRes.rows[0]!.cnt).toBe(beforeRes.rows[0]!.cnt);
        },
        { pool: appPool },
      );

      // ---------------------------------------------------------------------
      // Finding #5: `perspectives[].receivableMinor` subtracts write-offs while
      // `ownCautiousMinor` keeps written-off amounts in cautious own cost
      // ---------------------------------------------------------------------
      const dinnerClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "expense",
          transactionId: seeded.dinnerTxId,
          partyAlias: "DinnerMate",
          principalMinor: "20000",
          ownMinor: "10000",
        },
      });
      expect(dinnerClaimRes.statusCode, dinnerClaimRes.body).toBe(201);
      const dinnerClaimId = (
        dinnerClaimRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      const dinnerSettleRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(user),
        payload: {
          entries: [
            {
              day: "2026-07-04",
              kind: "bank",
              claimId: dinnerClaimId,
              amountMinor: "5000",
              currency: "PLN",
              transactionId: seeded.dinnerPartRepayTxId,
            },
            {
              day: "2026-07-05",
              kind: "write_off",
              claimId: dinnerClaimId,
              amountMinor: "3000",
              currency: "PLN",
            },
          ],
        },
      });
      expect(dinnerSettleRes.statusCode, dinnerSettleRes.body).toBe(201);

      const loansListRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-loans?view=mine&cautious=true",
        headers: {
          cookie: user.jar.header(),
          "x-workspace-id": user.workspaceId,
        },
      });
      expect(loansListRes.statusCode, loansListRes.body).toBe(200);
      const loansListBody = loansListRes.json() as {
        perspectives: Array<{
          transactionId: string;
          ownStandardMinor: string;
          ownCautiousMinor: string;
          receivableMinor: string;
        }>;
      };
      const dinnerPerspective = loansListBody.perspectives.find(
        (p) => p.transactionId === seeded.dinnerTxId,
      );
      expect(dinnerPerspective).toBeDefined();
      expect(dinnerPerspective!.ownStandardMinor).toBe("10000");
      expect(dinnerPerspective!.ownCautiousMinor).toBe("25000");
      expect(dinnerPerspective!.receivableMinor).toBe("12000");

      // ---------------------------------------------------------------------
      // Finding #6: `SETTLEMENT_EXCEEDS_OPEN_BALANCE` (409) on over-sized offset/write_off,
      // and `surplusDecision` rejected (422) on BOTH `offset` and `write_off`
      // ---------------------------------------------------------------------
      const overOffsetHttp = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(user),
        payload: {
          entries: [
            {
              day: "2026-07-05",
              kind: "offset",
              claimId: lentForOffsetId,
              counterClaimId: borrowedClaimId,
              amountMinor: "4001",
              currency: "PLN",
            },
          ],
        },
      });
      expect(overOffsetHttp.statusCode, overOffsetHttp.body).toBe(409);
      expect((overOffsetHttp.json() as { code?: string }).code).toBe(
        "SETTLEMENT_EXCEEDS_OPEN_BALANCE",
      );

      const overWriteOffHttp = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(user),
        payload: {
          entries: [
            {
              day: "2026-07-05",
              kind: "write_off",
              claimId: dinnerClaimId,
              amountMinor: "12001",
              currency: "PLN",
            },
          ],
        },
      });
      expect(overWriteOffHttp.statusCode, overWriteOffHttp.body).toBe(409);
      expect((overWriteOffHttp.json() as { code?: string }).code).toBe(
        "SETTLEMENT_EXCEEDS_OPEN_BALANCE",
      );

      const offsetSurplusHttp = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(user),
        payload: {
          entries: [
            {
              day: "2026-07-05",
              kind: "offset",
              claimId: lentForOffsetId,
              counterClaimId: borrowedClaimId,
              amountMinor: "1000",
              currency: "PLN",
              surplusDecision: { action: "separate" },
            },
          ],
        },
      });
      expect(offsetSurplusHttp.statusCode, offsetSurplusHttp.body).toBe(422);

      const writeOffSurplusHttp = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(user),
        payload: {
          entries: [
            {
              day: "2026-07-05",
              kind: "write_off",
              claimId: dinnerClaimId,
              amountMinor: "1000",
              currency: "PLN",
              surplusDecision: { action: "separate" },
            },
          ],
        },
      });
      expect(writeOffSurplusHttp.statusCode, writeOffSurplusHttp.body).toBe(422);

      await expect(
        withScope(
          user.ctx,
          (tx) =>
            settleClaims(tx, [
              {
                day: "2026-07-05",
                kind: "offset",
                claimId: lentForOffsetId,
                counterClaimId: borrowedClaimId,
                amount: { minor: 1000n, currency: "PLN" },
                transactionId: null,
                fx: null,
                surplusDecision: { action: "separate" },
              },
            ]),
          { pool: appPool },
        ),
      ).rejects.toThrow(ValidationError);

      // ---------------------------------------------------------------------
      // Finding #7: Uppercase UUID inputs normalize cleanly without 404 or duplicate balances
      // ---------------------------------------------------------------------
      const upperBalances = await withScope(
        user.ctx,
        (tx) =>
          settleClaims(tx, [
            {
              day: "2026-07-05",
              kind: "bank",
              claimId: cashClaimAId.toUpperCase(),
              amount: { minor: 1000n, currency: "PLN" },
              transactionId: seeded.upperCaseRepayTxId.toUpperCase(),
              counterClaimId: null,
              fx: null,
            },
            {
              day: "2026-07-05",
              kind: "bank",
              claimId: cashClaimAId.toLowerCase(),
              amount: { minor: 2000n, currency: "PLN" },
              transactionId: seeded.upperCaseRepayTxId.toLowerCase(),
              counterClaimId: null,
              fx: null,
            },
          ]),
        { pool: appPool },
      );
      expect(upperBalances).toHaveLength(1);
      expect(upperBalances[0]!.id).toBe(cashClaimAId);
      expect(upperBalances[0]!.open.minor).toBe(2000n);

      // ---------------------------------------------------------------------
      // Finding #4: Restore loads DB market_quotes for standalone foreign-currency
      // `personal_loans` claims even when no other EUR asset exists in archive!
      // ---------------------------------------------------------------------
      await adminPool.query(
        `INSERT INTO public.market_quotes (
           source, table_number, instrument, currency, effective_day, quoted_at, basis, value_n, value_d
         )
         VALUES
           ('nbp:table_a', '120/A/NBP/2026', 'EUR/PLN', 'PLN', '2026-07-01', '2026-07-01T12:00:00Z', 'fixing', 4, 1),
           ('nbp:table_a', '121/A/NBP/2026', 'EUR/PLN', 'PLN', '2026-07-02', '2026-07-02T12:00:00Z', 'fixing', 4, 1)
         ON CONFLICT (source, license_tier, instrument, mic, currency, basis, interval, effective_day)
         WHERE is_current = true AND interval = '1day'
         DO UPDATE SET value_n = EXCLUDED.value_n, value_d = EXCLUDED.value_d`,
      );

      const fxUser = await signUpUser(app, "fx-claim-src");
      const fxTarget = await signUpUser(app, "fx-claim-dst");
      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(fxUser),
        payload: {
          enabledModules: ["personal_loans", "investments_net_worth"],
        },
      });
      await withScope(
        fxUser.ctx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'PLN Only Checking', 'checking', 'PLN', 10000, '2026-07-01')`,
            [fxUser.workspaceId, fxUser.privateScopeId, fxUser.userId],
          );
        },
        { pool: appPool },
      );

      const eurClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(fxUser),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "BerlinFriend",
          principalMinor: "2500",
          currency: "EUR",
          occurredOn: "2026-07-01",
        },
      });
      expect(eurClaimRes.statusCode, eurClaimRes.body).toBe(201);

      const fxRunId = await backfill(
        fxUser.ctx,
        fxUser.privateScope,
        "2026-07-01",
        "2026-07-02",
        { pool: appPool },
      );
      await publish(fxRunId, { ctx: fxUser.ctx, pool: appPool });

      const fxZipBytes = await collectZipBytes(
        exportAll(fxUser.ctx, {
          view: "mine",
          pool: appPool,
          bootstrapDb: bootstrapPool,
          auditDb: auditPool,
          keyring,
        }),
      );

      // 1) Offline replay proves export.ts included EUR/PLN in permittedFxQuotes for standalone personal_loans
      const fxExportEntries = await readZipEntries(fxZipBytes);
      const fxReplayed = replayWealthDaysFromExport(fxExportEntries, {
        view: "mine",
        from: "2026-07-01",
        to: "2026-07-02",
      });
      const fxReplayDay2 = fxReplayed.days.find((d) => d.day === "2026-07-02");
      expect(fxReplayDay2?.receivablesMinor).toBe("10000");
      expect(fxReplayDay2?.totalMinor).toBe("20000");

      // 2) Strip permittedFxQuotes from manifest.json to force restore.ts DB market_quotes fallback via currencySet!
      const fxManifest = JSON.parse(
        Buffer.from(fxExportEntries.get("manifest.json")!).toString("utf8"),
      ) as {
        wealth?: { referenceCatalog?: { permittedFxQuotes?: unknown[] } };
      };
      expect(
        fxManifest.wealth?.referenceCatalog?.permittedFxQuotes?.length ?? 0,
      ).toBeGreaterThan(0);
      if (fxManifest.wealth?.referenceCatalog) {
        fxManifest.wealth.referenceCatalog.permittedFxQuotes = [];
      }
      fxExportEntries.set(
        "manifest.json",
        new Uint8Array(Buffer.from(JSON.stringify(fxManifest), "utf8")),
      );
      const fxNoManifestFxWriter = new ZipWriter(new Uint8ArrayWriter());
      for (const [fname, bytes] of fxExportEntries.entries()) {
        await fxNoManifestFxWriter.add(fname, new Uint8ArrayReader(bytes));
      }
      const fxZipNoManifestFx = await fxNoManifestFxWriter.close();

      const fxPlan = await planRestore(fxTarget.ctx, fxZipNoManifestFx, {
        pool: appPool,
      });
      await withScope(
        fxTarget.ctx,
        (tx) =>
          restoreArchive(tx, fxTarget.ctx, fxZipNoManifestFx, fxPlan.digest, {
            keyring,
          }),
        { pool: appPool },
      );

      const fxRestoredDay = await withScope(
        fxTarget.ctx,
        async (tx) => {
          const r = await tx.client.query<{
            receivables_minor: string;
            total_minor: string;
          }>(
            `SELECT receivables_minor::text AS receivables_minor,
                    total_minor::text AS total_minor
             FROM public.wealth_days
             WHERE day = '2026-07-02'`,
          );
          return r.rows[0];
        },
        { pool: appPool },
      );
      // 2500 EUR * 4 PLN/EUR = 10000 PLN receivables + 10000 PLN checking = 20000 PLN net worth!
      expect(fxRestoredDay).toEqual({
        receivables_minor: "10000",
        total_minor: "20000",
      });
    } finally {
      await app.close();
    }
  }, 120_000);

  it("hardens cross-model audit findings C1, C3, C4, C5, C6, I1, I3, I6, I11, and I12 (selective share auth/linked-doc/open-cap, cross-currency surplus conservation, offset party equality, settlement chronology & backdated asOf, neutral loan TWR/XIRR, write-off frozen base_minor & cashflow split, forecast repayments, valuation expectedRevision, and UI cash account selector)", async () => {
    const tmpDocDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-audit-c1-docs-"),
    );
    const docStorage = createDiskStorageBackend(
      path.join(tmpDocDir, "objects"),
    );
    const docBufferDir = path.join(tmpDocDir, "buffers");
    await fs.mkdir(docBufferDir, { recursive: true });

    const offlineRejectingFx = {
      source: "offline:test",
      spot: async () => {
        throw new Error("OFFLINE_FX_UNEXPECTED_NETWORK_CALL");
      },
      history: async () => {
        throw new Error("OFFLINE_FX_UNEXPECTED_NETWORK_CALL");
      },
    };

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      keyring,
      documentStorage: docStorage,
      documentBufferDir: docBufferDir,
      fxOptions: {
        country: "PL",
        nbpProvider: offlineRejectingFx,
        ecbProvider: offlineRejectingFx,
      },
      rateLimit: false,
    });

    try {
      // =====================================================================
      // 1. C1 — Selective sharing: session-only, explicit amountMinor <= open,
      //         reject settled claims, reject unassociated private document
      // =====================================================================
      const hhOwner = await signUpUser(app, "c1-owner");
      const hhMember = await signUpUser(app, "c1-member");
      const hh = await createHouseholdWorkspace(
        hhOwner.userId,
        {
          name: "C1 Share Hardening HH",
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
          country: "PL",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const hhWsId = hh.workspace.id;
      const inv = await invite(hh.ctx, hhMember.email, "member", {
        pool: appPool,
        auditDb: auditPool,
      });
      const acc = await acceptInvite(hhMember.userId, inv, {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
      });
      const memberHhCtx: Ctx = {
        workspace_id: hhWsId,
        user_id: hhMember.userId,
        role: acc.role,
      };
      const enableHhRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(hhOwner, hhWsId),
        payload: {
          enabledModules: ["household", "personal_loans", "receipts_invoices"],
        },
      });
      expect(enableHhRes.statusCode, enableHhRes.body).toBe(200);

      const memberPrivScopeId = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM public.scopes
           WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid`,
          [hhWsId, hhMember.userId],
        )
      ).rows[0]!.id;
      const memberPrivScopeObj: Scope = {
        workspace_id: hhWsId,
        scope_id: memberPrivScopeId,
        owner_user_id: hhMember.userId,
        visibility: "private",
      };

      const c1Seed = await withScope(
        memberHhCtx,
        async (tx) => {
          const accId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'C1 Bank', 'checking', 'PLN', 100000, '2026-06-01')
               RETURNING id`,
              [hhWsId, memberPrivScopeId, hhMember.userId],
            )
          ).rows[0]!.id;
          const txId = await post(
            tx,
            accId,
            {
              booked: "2026-06-10",
              occurred: "2026-06-10",
              amount: { minor: -20000n, currency: "PLN" },
              payee: "Private Dinner",
              title: "C1 test",
              sourceId: null,
            },
            identityPlnQuote("2026-06-10"),
          );
          const repayTxId = await post(
            tx,
            accId,
            {
              booked: "2026-06-12",
              occurred: "2026-06-12",
              amount: { minor: 10000n, currency: "PLN" },
              payee: "Friend",
              title: "Full Repay",
              sourceId: null,
            },
            identityPlnQuote("2026-06-12"),
          );
          const minimalPdf = Buffer.from(
            "%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n",
            "utf8",
          );
          const unassociatedDocId = await put(
            tx,
            memberPrivScopeObj,
            Readable.from(minimalPdf),
            {
              storage: docStorage,
              keyring,
              declaredFilename: "unassociated-secret.pdf",
              declaredMime: "application/pdf",
            },
          );
          const linkedDocId = await put(
            tx,
            memberPrivScopeObj,
            Readable.from(minimalPdf),
            {
              storage: docStorage,
              keyring,
              declaredFilename: "dinner-receipt.pdf",
              declaredMime: "application/pdf",
            },
          );
          await tx.client.query(
            `INSERT INTO public.document_transaction_links (
               workspace_id, scope_id, owner_user_id, visibility, document_id, transaction_id, allocated_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 20000)`,
            [hhWsId, memberPrivScopeId, hhMember.userId, linkedDocId, txId],
          );
          return { txId, repayTxId, unassociatedDocId, linkedDocId };
        },
        { pool: appPool },
      );

      const c1ClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(hhMember, hhWsId),
        payload: {
          kind: "expense",
          transactionId: c1Seed.txId,
          partyAlias: "KuzynC1",
          principalMinor: "10000",
          ownMinor: "10000",
        },
      });
      expect(c1ClaimRes.statusCode, c1ClaimRes.body).toBe(201);
      const c1ClaimId = (
        c1ClaimRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      // C1a: Omitting amountMinor rejected 422 (no implicit fallback to full principal!)
      const omitAmtShare = await app.inject({
        method: "POST",
        url: `/api/v1/personal-loans/${c1ClaimId}/share`,
        headers: mutatingHeaders(hhMember, hhWsId),
        payload: { label: "Missing amount" },
      });
      expect(omitAmtShare.statusCode, omitAmtShare.body).toBe(422);

      // C1b: amountMinor > openMinor rejected 422
      const overAmtShare = await app.inject({
        method: "POST",
        url: `/api/v1/personal-loans/${c1ClaimId}/share`,
        headers: mutatingHeaders(hhMember, hhWsId),
        payload: { label: "Too big", amountMinor: "10001" },
      });
      expect(overAmtShare.statusCode, overAmtShare.body).toBe(422);

      // C1c: PAT rejected 403 (session_only!)
      const memberPatRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: mutatingHeaders(hhMember, hhWsId),
        payload: {
          name: "MemberWritePat",
          scopes: ["write:transactions", "read:transactions"],
        },
      });
      expect(memberPatRes.statusCode, memberPatRes.body).toBe(201);
      const memberPat = (memberPatRes.json() as { token: string }).token;
      const patShareRes = await app.inject({
        method: "POST",
        url: `/api/v1/personal-loans/${c1ClaimId}/share`,
        headers: {
          authorization: `Bearer ${memberPat}`,
          "x-workspace-id": hhWsId,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { label: "PAT attempt", amountMinor: "10000" },
      });
      expect(patShareRes.statusCode, patShareRes.body).toBe(403);

      // C1d: Unassociated private document rejected 422 DOCUMENT_NOT_LINKED_TO_TRANSACTION
      const unassocDocShare = await app.inject({
        method: "POST",
        url: `/api/v1/personal-loans/${c1ClaimId}/share`,
        headers: mutatingHeaders(hhMember, hhWsId),
        payload: {
          label: "Bad doc",
          amountMinor: "10000",
          includeReceipt: true,
          sourceDocumentId: c1Seed.unassociatedDocId,
        },
      });
      expect(unassocDocShare.statusCode, unassocDocShare.body).toBe(422);
      expect((unassocDocShare.json() as { code: string }).code).toBe(
        "DOCUMENT_NOT_LINKED_TO_TRANSACTION",
      );

      // C1e: Explicitly linked receipt succeeds 201
      const linkedDocShare = await app.inject({
        method: "POST",
        url: `/api/v1/personal-loans/${c1ClaimId}/share`,
        headers: mutatingHeaders(hhMember, hhWsId),
        payload: {
          label: "Confirmed with receipt",
          amountMinor: "10000",
          includeReceipt: true,
          sourceDocumentId: c1Seed.linkedDocId,
        },
      });
      expect(linkedDocShare.statusCode, linkedDocShare.body).toBe(201);

      // C1f: Settling the claim completely, then trying to share -> 409 CLAIM_ALREADY_SETTLED
      const settleC1Res = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(hhMember, hhWsId),
        payload: {
          entries: [
            {
              day: "2026-06-12",
              kind: "bank",
              claimId: c1ClaimId,
              amountMinor: "10000",
              currency: "PLN",
              transactionId: c1Seed.repayTxId,
            },
          ],
        },
      });
      expect(settleC1Res.statusCode, settleC1Res.body).toBe(201);
      const settledShareRes = await app.inject({
        method: "POST",
        url: `/api/v1/personal-loans/${c1ClaimId}/share`,
        headers: mutatingHeaders(hhMember, hhWsId),
        payload: { label: "Already settled", amountMinor: "1000" },
      });
      expect(settledShareRes.statusCode, settledShareRes.body).toBe(409);
      expect((settledShareRes.json() as { code: string }).code).toBe(
        "CLAIM_ALREADY_SETTLED",
      );

      // =====================================================================
      // 2. C3, C4, C5, I1 (write-off), I6 (frozen EUR write-off), I11 (valuation revision)
      // =====================================================================
      const u = await signUpUser(app, "audit-settle");
      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(u),
        payload: {
          enabledModules: [
            "personal_loans",
            "investments_net_worth",
            "budgets",
          ],
        },
      });

      await adminPool.query(
        `INSERT INTO public.market_quotes (
           source, table_number, instrument, currency, effective_day, quoted_at, basis, value_n, value_d
         )
         VALUES
           ('nbp:a', '110/A/NBP/2026', 'EUR/PLN', 'PLN', '2026-06-10', '2026-06-10T12:00:00Z', 'fixing', 4, 1),
           ('nbp:a', '111/A/NBP/2026', 'EUR/PLN', 'PLN', '2026-06-11', '2026-06-11T12:00:00Z', 'fixing', 4, 1),
           ('nbp:a', '112/A/NBP/2026', 'EUR/PLN', 'PLN', '2026-06-12', '2026-06-12T12:00:00Z', 'fixing', 4, 1)
         ON CONFLICT (source, license_tier, instrument, mic, currency, basis, interval, effective_day)
         WHERE is_current = true AND interval = '1day'
         DO UPDATE SET value_n = EXCLUDED.value_n, value_d = EXCLUDED.value_d`,
      );

      const uSeed = await withScope(
        u.ctx,
        async (tx) => {
          const checkAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Audit Checking', 'checking', 'PLN', 100000, '2026-06-01')
               RETURNING id`,
              [u.workspaceId, u.privateScopeId, u.userId],
            )
          ).rows[0]!.id;
          const eurCashAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Audit EUR Cash', 'cash', 'EUR', 10000, '2026-06-01')
               RETURNING id`,
              [u.workspaceId, u.privateScopeId, u.userId],
            )
          ).rows[0]!.id;
          const woCatId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.categories (
                 workspace_id, scope_id, owner_user_id, visibility, name, kind
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'WriteOffCat', 'expense')
               RETURNING id`,
              [u.workspaceId, u.privateScopeId, u.userId],
            )
          ).rows[0]!.id;
          const woBudId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.budgets (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, period_kind, limit_minor, rollover, starts_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'WriteOff June', 'monthly', 20000, false, '2026-06-01')
               RETURNING id`,
              [u.workspaceId, u.privateScopeId, u.userId],
            )
          ).rows[0]!.id;
          await tx.client.query(
            `INSERT INTO public.budget_categories (
               workspace_id, scope_id, owner_user_id, visibility, budget_id, category_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid)`,
            [u.workspaceId, u.privateScopeId, u.userId, woBudId, woCatId],
          );

          const loanOutTx = await post(
            tx,
            checkAcc,
            {
              booked: "2026-06-10",
              occurred: "2026-06-10",
              amount: { minor: -10000n, currency: "PLN" },
              payee: "LendTarget",
              title: "Loan out",
              sourceId: null,
            },
            identityPlnQuote("2026-06-10"),
          );
          const repayTx15 = await post(
            tx,
            checkAcc,
            {
              booked: "2026-06-15",
              occurred: "2026-06-15",
              amount: { minor: 4000n, currency: "PLN" },
              payee: "LendTarget",
              title: "Repay on 15th",
              sourceId: null,
            },
            identityPlnQuote("2026-06-15"),
          );
          const repayTx10 = await post(
            tx,
            checkAcc,
            {
              booked: "2026-06-10",
              occurred: "2026-06-10",
              amount: { minor: 3000n, currency: "PLN" },
              payee: "LendTarget",
              title: "Backdated repay on 10th",
              sourceId: null,
            },
            identityPlnQuote("2026-06-10"),
          );
          return {
            checkAcc,
            eurCashAcc,
            woCatId,
            woBudId,
            loanOutTx,
            repayTx15,
            repayTx10,
          };
        },
        { pool: appPool },
      );

      // ---- C3: Cross-currency surplus conservation ----
      const c3OddClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(u),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "CrossCcyParty",
          principalMinor: "9999",
          currency: "PLN",
          occurredOn: "2026-06-10",
        },
      });
      expect(c3OddClaimRes.statusCode).toBe(201);
      const c3OddClaimId = (
        c3OddClaimRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      // 2500 EUR @ 4 PLN/EUR = 10000 PLN vs 9999 PLN open -> no integer EUR split equals 9999 PLN!
      const c3UnrepRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(u),
        payload: {
          entries: [
            {
              day: "2026-06-12",
              kind: "cash",
              claimId: c3OddClaimId,
              amountMinor: "2500",
              currency: "EUR",
              cashAccountId: uSeed.eurCashAcc,
              fx: {
                instrument: "EUR/PLN",
                currency: "PLN",
                n: "4",
                d: "1",
                at: "2026-06-12T12:00:00.000Z",
                source: "manual",
                basis: "fixing",
              },
              surplusDecision: { action: "return" },
            },
          ],
        },
      });
      expect(c3UnrepRes.statusCode, c3UnrepRes.body).toBe(422);
      expect((c3UnrepRes.json() as { code: string }).code).toBe(
        "UNREPRESENTABLE_SURPLUS_SPLIT",
      );

      // Exact representable split: 10000 PLN open + 3000 EUR @ 4 -> 2500 EUR applied (10000 PLN) + 500 EUR reverse claim!
      const c3ExactClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(u),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "CrossCcyParty",
          principalMinor: "10000",
          currency: "PLN",
          occurredOn: "2026-06-10",
        },
      });
      const c3ExactClaimId = (
        c3ExactClaimRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;
      const c3RepRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(u),
        payload: {
          entries: [
            {
              day: "2026-06-12",
              kind: "cash",
              claimId: c3ExactClaimId,
              amountMinor: "3000",
              currency: "EUR",
              cashAccountId: uSeed.eurCashAcc,
              fx: {
                instrument: "EUR/PLN",
                currency: "PLN",
                n: "4",
                d: "1",
                at: "2026-06-12T12:00:00.000Z",
                source: "manual",
                basis: "fixing",
              },
              surplusDecision: { action: "return" },
            },
          ],
        },
      });
      expect(c3RepRes.statusCode, c3RepRes.body).toBe(201);
      const c3RepBody = c3RepRes.json() as {
        settlements: Array<{ amountMinor: string; settledClaimMinor: string }>;
        createdSurplusClaimIds: string[];
      };
      expect(c3RepBody.settlements[0]).toMatchObject({
        amountMinor: "2500",
        settledClaimMinor: "10000",
      });
      expect(c3RepBody.createdSurplusClaimIds).toHaveLength(1);
      const reverseClaimRow = await withScope(
        u.ctx,
        (tx) =>
          tx.client.query<{
            principal_minor: string;
            currency: string;
            kind: string;
          }>(
            `SELECT principal_minor::text AS principal_minor, currency, kind
             FROM public.personal_loans
             WHERE id = $1::uuid`,
            [c3RepBody.createdSurplusClaimIds[0]!],
          ),
        { pool: appPool },
      );
      expect(reverseClaimRow.rows[0]).toEqual({
        principal_minor: "500",
        currency: "EUR",
        kind: "borrowed",
      });

      // ---- C4: Offset between two different local parties rejected 422 OFFSET_PARTY_MISMATCH ----
      const c4RecRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(u),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "PartyAlphaC4",
          principalMinor: "5000",
          currency: "PLN",
          occurredOn: "2026-06-10",
        },
      });
      const c4PayRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(u),
        payload: {
          visibility: "private",
          kind: "borrowed",
          partyAlias: "PartyBetaC4",
          principalMinor: "5000",
          currency: "PLN",
          occurredOn: "2026-06-10",
        },
      });
      const c4RecId = (c4RecRes.json() as { claims: Array<{ id: string }> })
        .claims[0]!.id;
      const c4PayId = (c4PayRes.json() as { claims: Array<{ id: string }> })
        .claims[0]!.id;

      const c4MismatchRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(u),
        payload: {
          entries: [
            {
              day: "2026-06-12",
              kind: "offset",
              claimId: c4RecId,
              counterClaimId: c4PayId,
              amountMinor: "2000",
              currency: "PLN",
            },
          ],
        },
      });
      expect(c4MismatchRes.statusCode, c4MismatchRes.body).toBe(422);
      expect((c4MismatchRes.json() as { code: string }).code).toBe(
        "OFFSET_PARTY_MISMATCH",
      );

      // ---- C5: Settlement chronology, tx date sync, bookedOn lock, backdated asOf balance ----
      const c5ClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(u),
        payload: {
          kind: "lent",
          transactionId: uSeed.loanOutTx,
          partyAlias: "ChronoParty",
          principalMinor: "10000",
        },
      });
      expect(c5ClaimRes.statusCode, c5ClaimRes.body).toBe(201);
      const c5ClaimId = (c5ClaimRes.json() as { claims: Array<{ id: string }> })
        .claims[0]!.id;

      // C5a: Settlement before claim occurred_on -> 422 SETTLEMENT_BEFORE_CLAIM
      const beforeClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(u),
        payload: {
          entries: [
            {
              day: "2026-06-09",
              kind: "write_off",
              claimId: c5ClaimId,
              amountMinor: "1000",
              currency: "PLN",
            },
          ],
        },
      });
      expect(beforeClaimRes.statusCode, beforeClaimRes.body).toBe(422);
      expect((beforeClaimRes.json() as { code: string }).code).toBe(
        "SETTLEMENT_BEFORE_CLAIM",
      );

      // C5b: Bank settlement day != tx.booked_on -> 422 SETTLEMENT_DATE_MISMATCH
      const dateMismatchRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(u),
        payload: {
          entries: [
            {
              day: "2026-06-14",
              kind: "bank",
              claimId: c5ClaimId,
              amountMinor: "4000",
              currency: "PLN",
              transactionId: uSeed.repayTx15,
            },
          ],
        },
      });
      expect(dateMismatchRes.statusCode, dateMismatchRes.body).toBe(422);
      expect((dateMismatchRes.json() as { code: string }).code).toBe(
        "SETTLEMENT_DATE_MISMATCH",
      );

      // C5c: Valid settlement on 2026-06-15 (4000), then backdated settlement on 2026-06-10 (3000)
      const s15Res = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(u),
        payload: {
          entries: [
            {
              day: "2026-06-15",
              kind: "bank",
              claimId: c5ClaimId,
              amountMinor: "4000",
              currency: "PLN",
              transactionId: uSeed.repayTx15,
            },
          ],
        },
      });
      expect(s15Res.statusCode, s15Res.body).toBe(201);

      // Attempting backdated 6001 on 2026-06-10 fails 409 because lifetime capacity is 10000 - 4000 = 6000!
      const overBackdateRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(u),
        payload: {
          entries: [
            {
              day: "2026-06-10",
              kind: "write_off",
              claimId: c5ClaimId,
              amountMinor: "6001",
              currency: "PLN",
            },
          ],
        },
      });
      expect(overBackdateRes.statusCode, overBackdateRes.body).toBe(409);
      expect((overBackdateRes.json() as { code: string }).code).toBe(
        "SETTLEMENT_EXCEEDS_OPEN_BALANCE",
      );

      // Valid backdated 3000 on 2026-06-10 -> returned ClaimBalance as of 2026-06-10 MUST be 7000 (ignores future 2026-06-15 settlement!)
      const s10Res = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(u),
        payload: {
          entries: [
            {
              day: "2026-06-10",
              kind: "bank",
              claimId: c5ClaimId,
              amountMinor: "3000",
              currency: "PLN",
              transactionId: uSeed.repayTx10,
            },
          ],
        },
      });
      expect(s10Res.statusCode, s10Res.body).toBe(201);
      const s10Bal = (
        s10Res.json() as {
          balances: Array<{ id: string; open: { minor: string } }>;
        }
      ).balances.find((b) => b.id === c5ClaimId)!;
      expect(s10Bal.open.minor).toBe("7000");

      // C5d: PATCH bookedOn blocked on BOTH loan-linked tx (409 LINKED_PERSONAL_LOAN) and settlement-linked tx (409 LINKED_PERSONAL_SETTLEMENT)
      const patchLoanTxDate = await app.inject({
        method: "PATCH",
        url: `/api/v1/transactions/${uSeed.loanOutTx}`,
        headers: mutatingHeaders(u),
        payload: { revision: "1", bookedOn: "2026-06-11" },
      });
      expect(patchLoanTxDate.statusCode, patchLoanTxDate.body).toBe(409);
      expect((patchLoanTxDate.json() as { code: string }).code).toBe(
        "LINKED_PERSONAL_LOAN",
      );
      const patchSettleTxDate = await app.inject({
        method: "PATCH",
        url: `/api/v1/transactions/${uSeed.repayTx15}`,
        headers: mutatingHeaders(u),
        payload: { revision: "1", bookedOn: "2026-06-16" },
      });
      expect(patchSettleTxDate.statusCode, patchSettleTxDate.body).toBe(409);
      expect((patchSettleTxDate.json() as { code: string }).code).toBe(
        "LINKED_PERSONAL_SETTLEMENT",
      );

      // ---- I6 & I1 (write-off): Foreign EUR write-off freezes base_minor (4000 PLN @ 4/1); mutating market_quotes to 5/1 MUST NOT drift analytics/budgets! ----
      const eurWoClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(u),
        payload: {
          visibility: "private",
          kind: "lent",
          partyAlias: "EurWriteOffFriend",
          principalMinor: "1000",
          currency: "EUR",
          occurredOn: "2026-06-10",
        },
      });
      expect(eurWoClaimRes.statusCode).toBe(201);
      const eurWoClaimId = (
        eurWoClaimRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      const eurWoSettleRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(u),
        payload: {
          entries: [
            {
              day: "2026-06-12",
              kind: "write_off",
              claimId: eurWoClaimId,
              amountMinor: "1000",
              currency: "EUR",
              categoryId: uSeed.woCatId,
            },
          ],
        },
      });
      expect(eurWoSettleRes.statusCode, eurWoSettleRes.body).toBe(201);
      expect(
        (
          eurWoSettleRes.json() as {
            settlements: Array<{ baseMinor: string | null }>;
          }
        ).settlements[0]!.baseMinor,
      ).toBe("4000");

      // Now mutate EUR/PLN market_quotes across 2026-06-10..2026-06-12 from 4/1 to 5/1!
      await adminPool.query(
        `UPDATE public.market_quotes
         SET value_n = 5, value_d = 1
         WHERE instrument = 'EUR/PLN'
           AND effective_day BETWEEN '2026-06-10' AND '2026-06-12'`,
      );

      // Verify report(), typicalSpend(), evaluateBudgets() stay frozen at 4000n (NOT 5000n!), AND bankExpense on 2026-06-12 is 0n!
      const woDayChecks = await withScope(
        u.ctx,
        async (tx) => {
          const rep = await report(tx, "mine", "2026-06-12", "2026-06-13");
          const typ = await typicalSpend(
            tx,
            "mine",
            { from: "2026-06-12", to: "2026-06-13" },
            true,
          );
          const buds = await evaluateBudgets(tx, "mine", "2026-06-15");
          return { rep, typ, buds };
        },
        { pool: appPool },
      );
      expect(woDayChecks.rep.income).toBe(0n);
      expect(woDayChecks.rep.expense).toBe(4000n);
      expect(woDayChecks.rep.economicExpense).toBe(4000n);
      expect(woDayChecks.rep.economicNet).toBe(-4000n);
      expect(woDayChecks.rep.writeOffExpense).toBe(4000n);
      // Bank cashflow on 2026-06-12 includes the +3000 EUR (+12000 PLN) cash repayment inflow (neutralized in economic income=0),
      // while the non-cash EUR write-off produces bankExpense=0n!
      expect(woDayChecks.rep.bankIncome).toBe(12000n);
      expect(woDayChecks.rep.bankExpense).toBe(0n);
      expect(woDayChecks.rep.bankNet).toBe(12000n);
      expect(woDayChecks.typ.value).toBe(4000n);
      expect(
        woDayChecks.buds.budgets.find((b) => b.id === uSeed.woBudId)!.spentMinor,
      ).toBe(4000n);

      // ---- Restore tamper checks for C3, C4, C5, I6 ----
      const uZip = await collectZipBytes(
        exportAll(u.ctx, {
          view: "mine",
          pool: appPool,
          bootstrapDb: bootstrapPool,
          auditDb: auditPool,
          keyring,
        }),
      );
      const tamperSettlementsZip = async (
        mutate: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
      ): Promise<Uint8Array> => {
        const entries = await readZipEntries(uZip);
        const manifest = JSON.parse(
          Buffer.from(entries.get("manifest.json")!).toString("utf8"),
        ) as {
          files: Array<{
            path: string;
            sha256: string;
            bytes: number;
            rows?: number;
          }>;
          counts?: Record<string, number>;
        };
        const rows = JSON.parse(
          Buffer.from(entries.get("personal_settlements.json")!).toString("utf8"),
        ) as Array<Record<string, unknown>>;
        const mutated = mutate(rows);
        const bytes = new Uint8Array(
          Buffer.from(JSON.stringify(mutated, null, 2), "utf8"),
        );
        entries.set("personal_settlements.json", bytes);
        const mf = manifest.files.find(
          (f) => f.path === "personal_settlements.json",
        )!;
        mf.sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
        mf.bytes = bytes.byteLength;
        if (typeof mf.rows === "number") {
          mf.rows = mutated.length;
        }
        if (manifest.counts && typeof manifest.counts.personal_settlements === "number") {
          manifest.counts.personal_settlements = mutated.length;
        }
        entries.set(
          "manifest.json",
          new Uint8Array(Buffer.from(JSON.stringify(manifest, null, 2), "utf8")),
        );
        const zw = new ZipWriter(new Uint8ArrayWriter());
        for (const [k, v] of entries.entries()) {
          await zw.add(k, new Uint8ArrayReader(v));
        }
        return zw.close();
      };

      const tamperTarget = await signUpUser(app, "audit-tamper-dst");
      // Tamper C3: bad cross-currency settled_claim_minor
      const badFxZip = await tamperSettlementsZip((rows) =>
        rows.map((r) =>
          r.claim_id === c3ExactClaimId ? { ...r, settled_claim_minor: "9999" } : r,
        ),
      );
      await expect(
        planRestore(tamperTarget.ctx, badFxZip, { pool: appPool }),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
      });

      // Tamper C5: settlement before claim occurred_on
      const badChronoZip = await tamperSettlementsZip((rows) =>
        rows.map((r) =>
          r.claim_id === eurWoClaimId ? { ...r, settled_on: "2026-06-01" } : r,
        ),
      );
      await expect(
        planRestore(tamperTarget.ctx, badChronoZip, { pool: appPool }),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
      });

      // Tamper I6: null base_minor on write_off
      const badWoBaseZip = await tamperSettlementsZip((rows) =>
        rows.map((r) =>
          r.claim_id === eurWoClaimId ? { ...r, base_minor: null } : r,
        ),
      );
      await expect(
        planRestore(tamperTarget.ctx, badWoBaseZip, { pool: appPool }),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
      });

      // Tamper C4: cross-party offset between c4RecId (PartyAlphaC4) and c4PayId (PartyBetaC4)
      const badOffsetZip = await tamperSettlementsZip((rows) => {
        const sample = rows[0]!;
        return [
          ...rows,
          {
            ...sample,
            id: crypto.randomUUID(),
            claim_id: c4RecId,
            counter_claim_id: c4PayId,
            kind: "offset",
            settled_on: "2026-06-12",
            amount_minor: "1000",
            currency: "PLN",
            settled_claim_minor: "1000",
            base_minor: null,
            transaction_id: null,
            fx_snapshot_id: null,
            fx_n: null,
            fx_d: null,
            fx_source: null,
            fx_as_of: null,
            category_id: null,
          },
        ];
      });
      await expect(
        planRestore(tamperTarget.ctx, badOffsetZip, { pool: appPool }),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
      });

      // ---- I11: expectedRevision optimistic concurrency on POST /personal-loans/:id/valuations ----
      const val1Res = await app.inject({
        method: "POST",
        url: `/api/v1/personal-loans/${c4RecId}/valuations`,
        headers: mutatingHeaders(u),
        payload: { asOf: "2026-06-20", recoverableMinor: "4000" },
      });
      expect(val1Res.statusCode, val1Res.body).toBe(201);
      const val1Rev = (
        val1Res.json() as { valuation: { revision: string } }
      ).valuation.revision;
      expect(val1Rev).toBe("1");

      const val2Res = await app.inject({
        method: "POST",
        url: `/api/v1/personal-loans/${c4RecId}/valuations`,
        headers: mutatingHeaders(u),
        payload: {
          asOf: "2026-06-20",
          recoverableMinor: "3500",
          expectedRevision: "1",
        },
      });
      expect(val2Res.statusCode, val2Res.body).toBe(201);
      expect(
        (val2Res.json() as { valuation: { revision: string } }).valuation.revision,
      ).toBe("2");

      const staleValRes = await app.inject({
        method: "POST",
        url: `/api/v1/personal-loans/${c4RecId}/valuations`,
        headers: mutatingHeaders(u),
        payload: {
          asOf: "2026-06-20",
          recoverableMinor: "3000",
          expectedRevision: "1",
        },
      });
      expect(staleValRes.statusCode, staleValRes.body).toBe(409);
      expect((staleValRes.json() as { code: string }).code).toBe(
        "REVISION_CONFLICT",
      );

      // =====================================================================
      // 3. C6 — Neutral loan movements MUST return 0 bps TWR/XIRR (NOT +5000 bps!)
      // =====================================================================
      const c6User = await signUpUser(app, "audit-c6-twr");
      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(c6User),
        payload: {
          enabledModules: ["personal_loans", "investments_net_worth"],
        },
      });

      const c6Seed = await withScope(
        c6User.ctx,
        async (tx) => {
          const accId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'TWR Bank', 'checking', 'PLN', 100000, '2026-06-01')
               RETURNING id`,
              [c6User.workspaceId, c6User.privateScopeId, c6User.userId],
            )
          ).rows[0]!.id;
          // Day 2: lend 50000 -> bank drops to 50000, receivable rises to 50000 -> total wealth stays 100000!
          const lendTx = await post(
            tx,
            accId,
            {
              booked: "2026-06-02",
              occurred: "2026-06-02",
              amount: { minor: -50000n, currency: "PLN" },
              payee: "Borrower",
              title: "Neutral loan out",
              sourceId: null,
            },
            identityPlnQuote("2026-06-02"),
          );
          // Day 3: repay 20000 -> bank rises to 70000, receivable drops to 30000 -> total wealth stays 100000!
          const repayTx = await post(
            tx,
            accId,
            {
              booked: "2026-06-03",
              occurred: "2026-06-03",
              amount: { minor: 20000n, currency: "PLN" },
              payee: "Borrower",
              title: "Neutral loan repayment",
              sourceId: null,
            },
            identityPlnQuote("2026-06-03"),
          );
          return { lendTx, repayTx };
        },
        { pool: appPool },
      );

      const c6LoanRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(c6User),
        payload: {
          kind: "lent",
          transactionId: c6Seed.lendTx,
          partyAlias: "NeutralBorrower",
          principalMinor: "50000",
        },
      });
      expect(c6LoanRes.statusCode, c6LoanRes.body).toBe(201);
      const c6LoanId = (c6LoanRes.json() as { claims: Array<{ id: string }> })
        .claims[0]!.id;
      const c6RepayRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(c6User),
        payload: {
          entries: [
            {
              day: "2026-06-03",
              kind: "bank",
              claimId: c6LoanId,
              amountMinor: "20000",
              currency: "PLN",
              transactionId: c6Seed.repayTx,
            },
          ],
        },
      });
      expect(c6RepayRes.statusCode, c6RepayRes.body).toBe(201);

      const c6RunId = await backfill(
        c6User.ctx,
        c6User.privateScope,
        "2026-06-01",
        "2026-06-03",
        { pool: appPool },
      );
      await publish(c6RunId, { ctx: c6User.ctx, pool: appPool });

      const c6WealthDays = await withScope(
        c6User.ctx,
        (tx) =>
          tx.client.query<{ day: string; total_minor: string }>(
            `SELECT day::text AS day, total_minor::text AS total_minor
             FROM public.wealth_days
             WHERE day BETWEEN '2026-06-01' AND '2026-06-03'
             ORDER BY day ASC`,
          ),
        { pool: appPool },
      );
      expect(c6WealthDays.rows).toEqual([
        { day: "2026-06-01", total_minor: "100000" },
        { day: "2026-06-02", total_minor: "100000" },
        { day: "2026-06-03", total_minor: "100000" },
      ]);

      const c6PerfRes = await app.inject({
        method: "GET",
        url: "/api/v1/net-worth/performance?view=mine&from=2026-06-01&to=2026-06-03",
        headers: {
          cookie: c6User.jar.header(),
          "x-workspace-id": c6User.workspaceId,
        },
      });
      expect(c6PerfRes.statusCode, c6PerfRes.body).toBe(200);
      const c6Perf = c6PerfRes.json() as {
        twr: { bps: string | null };
        externalFlowsCount: number;
      };
      // 3 unchanged 100000 wealth points + -50000 lend + +20000 repay -> 0 bps TWR (NEVER +5000 bps!)
      expect(c6Perf.twr.bps).toBe("0");
      expect(c6Perf.externalFlowsCount).toBe(0);

      // Partial allocation on Day 4: -70000 outflow where 50000 is lent & 20000 is own consumption ->
      // wealth drops 100000 -> 80000, external cashflow is -20000 (not -70000!), so TWR stays 0 bps!
      const c6PartialTxId = await withScope(
        c6User.ctx,
        async (tx) => {
          const accRow = await tx.client.query<{ id: string }>(
            "SELECT id FROM public.accounts WHERE name = 'TWR Bank' LIMIT 1",
          );
          return post(
            tx,
            accRow.rows[0]!.id,
            {
              booked: "2026-06-04",
              occurred: "2026-06-04",
              amount: { minor: -70000n, currency: "PLN" },
              payee: "MixedOut",
              title: "50000 lent + 20000 consumption",
              sourceId: null,
            },
            identityPlnQuote("2026-06-04"),
          );
        },
        { pool: appPool },
      );
      const c6PartialLoanRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(c6User),
        payload: {
          kind: "expense",
          transactionId: c6PartialTxId,
          partyAlias: "NeutralBorrower",
          principalMinor: "50000",
          ownMinor: "20000",
        },
      });
      expect(c6PartialLoanRes.statusCode, c6PartialLoanRes.body).toBe(201);
      const c6Run2Id = await backfill(
        c6User.ctx,
        c6User.privateScope,
        "2026-06-01",
        "2026-06-04",
        { pool: appPool },
      );
      await publish(c6Run2Id, { ctx: c6User.ctx, pool: appPool });
      const c6Perf2Res = await app.inject({
        method: "GET",
        url: "/api/v1/net-worth/performance?view=mine&from=2026-06-01&to=2026-06-04",
        headers: {
          cookie: c6User.jar.header(),
          "x-workspace-id": c6User.workspaceId,
        },
      });
      expect(c6Perf2Res.statusCode, c6Perf2Res.body).toBe(200);
      const c6Perf2 = c6Perf2Res.json() as {
        twr: { bps: string | null };
        externalFlowsCount: number;
      };
      expect(c6Perf2.twr.bps).toBe("0");
      expect(c6Perf2.externalFlowsCount).toBe(1);

      // =====================================================================
      // 4. I3 — Forecast excludes outgoing `borrowed` repayments even when `personal_loans` is disabled
      // =====================================================================
      const i3User = await signUpUser(app, "audit-i3-fc");
      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(i3User),
        payload: { enabledModules: ["personal_loans", "subscriptions_cards"] },
      });

      const i3Seed = await withScope(
        i3User.ctx,
        async (tx) => {
          const accId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'FC Bank', 'checking', 'PLN', 200000, '2026-01-01')
               RETURNING id`,
              [i3User.workspaceId, i3User.privateScopeId, i3User.userId],
            )
          ).rows[0]!.id;
          for (const d of ["2026-03-10", "2026-04-10", "2026-05-10"] as const) {
            await post(
              tx,
              accId,
              {
                booked: d,
                occurred: d,
                amount: { minor: -10000n, currency: "PLN" },
                payee: "Shop",
                title: "Groceries",
                sourceId: null,
              },
              identityPlnQuote(d),
            );
          }
          const repayBorrowTx = await post(
            tx,
            accId,
            {
              booked: "2026-05-15",
              occurred: "2026-05-15",
              amount: { minor: -25000n, currency: "PLN" },
              payee: "Lender",
              title: "Repay borrowed money",
              sourceId: null,
            },
            identityPlnQuote("2026-05-15"),
          );
          return { repayBorrowTx };
        },
        { pool: appPool },
      );

      const i3BorrowRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(i3User),
        payload: {
          visibility: "private",
          kind: "borrowed",
          partyAlias: "LenderI3",
          principalMinor: "50000",
          currency: "PLN",
          occurredOn: "2026-05-01",
        },
      });
      const i3BorrowId = (
        i3BorrowRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      const i3SettleRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(i3User),
        payload: {
          entries: [
            {
              day: "2026-05-15",
              kind: "bank",
              claimId: i3BorrowId,
              amountMinor: "25000",
              currency: "PLN",
              transactionId: i3Seed.repayBorrowTx,
            },
          ],
        },
      });
      expect(i3SettleRes.statusCode, i3SettleRes.body).toBe(201);

      // Disable personal_loans module completely (keeping subscriptions_cards for forecast) -> forecast MUST STILL exclude the 25000 repayment!
      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(i3User),
        payload: { enabledModules: ["subscriptions_cards"] },
      });

      const i3FcRes = await app.inject({
        method: "GET",
        url: "/api/v1/forecast?months=3&view=mine&asOf=2026-06-15",
        headers: {
          cookie: i3User.jar.header(),
          "x-workspace-id": i3User.workspaceId,
        },
      });
      expect(i3FcRes.statusCode, i3FcRes.body).toBe(200);
      expect(
        (
          i3FcRes.json() as {
            historyBasis: { totalVariableExpenseMinor: string };
          }
        ).historyBasis.totalVariableExpenseMinor,
      ).toBe("30000"); // 3x10000 groceries ONLY, NOT 55000!

      // =====================================================================
      // 5. Static UI regression checks for C1, C4, C5, I3, I12
      // =====================================================================
      const repoRoot = path.resolve(import.meta.dirname, "../..");
      const personalLoansUi = await fs.readFile(
        path.join(repoRoot, "apps/web/src/features/PersonalLoans.tsx"),
        "utf8",
      );
      const forecastUi = await fs.readFile(
        path.join(repoRoot, "apps/web/src/features/Forecast.tsx"),
        "utf8",
      );
      expect(personalLoansUi).toContain('data-testid="pl-settle-cash-account"');
      expect(personalLoansUi).toContain("other.partyId !== claim.partyId");
      expect(personalLoansUi).toContain("cashAccountId: settleCashAccountId");
      expect(personalLoansUi).toContain('settleKind === "bank" && settleTxId.length > 0');
      expect(personalLoansUi).toContain("claim.transactionId &&\n                      !isSettled");
      expect(forecastUi).toContain('data-testid="forecast-exclude-projects-toggle"');
      expect(forecastUi).toContain("excludeTypicalProjects");
    } finally {
      await app.close();
      await docStorage.close?.();
      await fs.rm(tmpDocDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 120_000);

  it("round-2 I1 regression: keeps categorized bank loan outflow and repayment inflow visible in bankIncome/bankExpense/Bank Sankey without netting while economic income/expense stays 0", async () => {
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
      const user = await signUpUser(app, "i1-bank-directional");
      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(user),
        payload: { enabledModules: ["personal_loans"] },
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
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'I1 Bank', 'checking', 'PLN', 200000, '2026-01-01')
             RETURNING id`,
            [user.ctx.workspace_id, user.privateScopeId, user.ctx.user_id],
          );
          const accId = accRes.rows[0]!.id;

          const loanCatRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Znajomi', 'expense')
             RETURNING id`,
            [user.ctx.workspace_id, user.privateScopeId, user.ctx.user_id],
          );
          const loanCatId = loanCatRes.rows[0]!.id;

          const shopCatRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Zakupy', 'expense')
             RETURNING id`,
            [user.ctx.workspace_id, user.privateScopeId, user.ctx.user_id],
          );
          const shopCatId = shopCatRes.rows[0]!.id;

          // Month 1 (2026-06): -20000 lent + +20000 bank repayment in SAME expense category
          const lentTxId = await post(
            tx,
            accId,
            {
              booked: "2026-06-10",
              occurred: "2026-06-10",
              amount: { minor: -20000n, currency: "PLN" },
              payee: "Marek Loan",
              title: "Pożyczka dla Marka",
              sourceId: null,
            },
            identityPlnQuote("2026-06-10"),
            { categoryId: loanCatId },
          );
          const repayTxId = await post(
            tx,
            accId,
            {
              booked: "2026-06-20",
              occurred: "2026-06-20",
              amount: { minor: 20000n, currency: "PLN" },
              payee: "Marek Repay",
              title: "Zwrot od Marka",
              sourceId: null,
            },
            identityPlnQuote("2026-06-20"),
            { categoryId: loanCatId },
          );

          // Month 2 (2026-07): ordinary -10000 purchase + +3000 merchant refund in SAME expense category
          await post(
            tx,
            accId,
            {
              booked: "2026-07-05",
              occurred: "2026-07-05",
              amount: { minor: -10000n, currency: "PLN" },
              payee: "Sklep",
              title: "Buty",
              sourceId: null,
            },
            identityPlnQuote("2026-07-05"),
            { categoryId: shopCatId },
          );
          await post(
            tx,
            accId,
            {
              booked: "2026-07-08",
              occurred: "2026-07-08",
              amount: { minor: 3000n, currency: "PLN" },
              payee: "Sklep",
              title: "Zwrot częściowy",
              sourceId: null,
            },
            identityPlnQuote("2026-07-08"),
            { categoryId: shopCatId },
          );

          return { loanCatId, lentTxId, repayTxId };
        },
        { pool: appPool },
      );

      const loanRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(user),
        payload: {
          kind: "lent",
          transactionId: seeded.lentTxId,
          partyAlias: "MarekI1",
          principalMinor: "20000",
        },
      });
      expect(loanRes.statusCode, loanRes.body).toBe(201);
      const claimId = (loanRes.json() as { claims: Array<{ id: string }> })
        .claims[0]!.id;

      const settleRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(user),
        payload: {
          entries: [
            {
              day: "2026-06-20",
              kind: "bank",
              claimId,
              amountMinor: "20000",
              currency: "PLN",
              transactionId: seeded.repayTxId,
            },
          ],
        },
      });
      expect(settleRes.statusCode, settleRes.body).toBe(201);

      const checks = await withScope(
        user.ctx,
        async (tx) => {
          const june = await report(tx, "mine", "2026-06-01", "2026-07-01");
          const july = await report(tx, "mine", "2026-07-01", "2026-08-01");
          const annual = await yearlyBreakdown(tx, "mine", 2026);
          return { june, july, annual };
        },
        { pool: appPool },
      );

      // June: categorized -20000 lent + +20000 repayment in SAME category
      expect(checks.june.income).toBe(0n);
      expect(checks.june.expense).toBe(0n);
      expect(checks.june.net).toBe(0n);
      expect(checks.june.bankIncome).toBe(20000n);
      expect(checks.june.bankExpense).toBe(20000n);
      expect(checks.june.bankNet).toBe(0n);
      expect(checks.june.bankFlows).toHaveLength(2);
      expect(
        checks.june.bankFlows.some(
          (f) => f.target === "pool" && f.amountMinor === 20000n,
        ),
      ).toBe(true);
      expect(
        checks.june.bankFlows.some(
          (f) => f.source === "pool" && f.amountMinor === 20000n,
        ),
      ).toBe(true);

      // July: ordinary merchant refund still nets in economic cashflow (expense=7000, income=0),
      // while bank cashflow shows directional movements (bankIncome=3000, bankExpense=10000, bankNet=-7000)
      expect(checks.july.income).toBe(0n);
      expect(checks.july.expense).toBe(7000n);
      expect(checks.july.net).toBe(-7000n);
      expect(checks.july.bankIncome).toBe(3000n);
      expect(checks.july.bankExpense).toBe(10000n);
      expect(checks.july.bankNet).toBe(-7000n);

      // Yearly summary preserves directional bank flows across both months
      expect(checks.annual.summary.income).toBe(0n);
      expect(checks.annual.summary.expense).toBe(7000n);
      expect(checks.annual.summary.bankIncome).toBe(23000n);
      expect(checks.annual.summary.bankExpense).toBe(30000n);
      expect(checks.annual.summary.bankNet).toBe(-7000n);
    } finally {
      await app.close();
    }
  }, 60_000);
});
