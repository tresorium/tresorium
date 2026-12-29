import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import { EXPORTABLE_TABLES, exportAll } from "../../apps/api/src/export.js";
import {
  getProjectStatus,
  typicalSpend,
} from "../../apps/api/src/projects.js";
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
  computeProjectStatus,
  MODULE_CATALOG,
  type Period,
  type PriceProvider,
  type ProjectStatus,
  post,
  type Quote,
  RELEASED_MODULES,
  report,
  split,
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

function createStaticFxProvider(): PriceProvider {
  const quoteFor = (from: string, to: string, day: string): Quote => {
    const pair = `${from.toUpperCase()}/${to.toUpperCase()}`;
    if (from.toUpperCase() === to.toUpperCase()) {
      return {
        instrument: pair,
        currency: to.toUpperCase(),
        value: { n: 1n, d: 1n },
        at: `${day}T12:00:00.000Z`,
        source: "identity",
        basis: "fixing",
      };
    }
    // Exact test rates from M3v2-22 brief:
    // 4 PLN = 1 EUR -> PLN/EUR = 1/4, EUR/PLN = 4/1
    // 25 CZK = 1 EUR -> CZK/EUR = 1/25, EUR/CZK = 25/1
    // 25 CZK = 4 PLN -> CZK/PLN = 4/25, PLN/CZK = 25/4
    const ratios: Record<string, { n: bigint; d: bigint }> = {
      "PLN/EUR": { n: 1n, d: 4n },
      "EUR/PLN": { n: 4n, d: 1n },
      "CZK/EUR": { n: 1n, d: 25n },
      "EUR/CZK": { n: 25n, d: 1n },
      "CZK/PLN": { n: 4n, d: 25n },
      "PLN/CZK": { n: 25n, d: 4n },
      "USD/PLN": { n: 4n, d: 1n },
      "PLN/USD": { n: 1n, d: 4n },
      "EUR/USD": { n: 1n, d: 1n },
      "USD/EUR": { n: 1n, d: 1n },
      "GBP/PLN": { n: 2n, d: 1n },
      "PLN/GBP": { n: 1n, d: 2n },
      "EUR/GBP": { n: 2n, d: 1n },
      "GBP/EUR": { n: 1n, d: 2n },
    };
    const ratio = ratios[pair];
    if (!ratio) {
      throw new Error(`No mock FX quote configured for ${pair}`);
    }
    return {
      instrument: pair,
      currency: to.toUpperCase(),
      value: ratio,
      at: `${day}T12:00:00.000Z`,
      source: "nbp:table_a",
      basis: "fixing",
    };
  };

  return {
    spot: async (instrument, currency) =>
      quoteFor(instrument, currency, "2026-06-15"),
    history: async (instrument, currency, _from, to) => [
      quoteFor(instrument, currency, to),
    ],
  };
}

describe("M3v2-22 · Preserve project cashflow (3-currency project & trip budgets)", () => {
  const ORIGIN = "http://localhost:3522";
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
    expect(appliedVersions).toContain(43);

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

  let signUpIpSeq = 1;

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
    const email = `proj-${label}-${crypto.randomBytes(4).toString("hex")}@example.test`;
    const password = "StrongPassword!2026#Projects";
    const jar = new CookieJar();
    const remoteAddress = `127.0.1.${signUpIpSeq++}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      remoteAddress,
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "user-agent": `TresoriumProjectsTest/${label}`,
      },
      payload: { email, password, name: `Project User ${label}` },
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

  it("computes pure 3-currency ProjectStatus formulas, scenario FX isolation, missing FX incompleteness, and releases projects opt-in", () => {
    expect(RELEASED_MODULES.has("projects")).toBe(true);
    expect(MODULE_CATALOG.projects.defaultEnabled).toBe(false);

    const statusRes = computeProjectStatus({
      budgetMinor: 200000n,
      projectCurrency: "EUR",
      baseCurrency: "PLN",
      parts: [
        {
          id: crypto.randomUUID(),
          partKind: "expense",
          originalMinor: 40000n,
          originalCurrency: "PLN",
          projectMinor: 10000n,
          baseMinor: 40000n,
          categoryId: null,
          occurredOn: "2026-06-10",
          label: "Bilety PKP",
          scenarioFx: null,
        },
        {
          id: crypto.randomUUID(),
          partKind: "expense",
          originalMinor: 250000n,
          originalCurrency: "CZK",
          projectMinor: 10000n,
          baseMinor: 40000n,
          categoryId: null,
          occurredOn: "2026-06-11",
          label: "Hotel Praga",
          scenarioFx: null,
        },
        {
          id: crypto.randomUUID(),
          partKind: "refund",
          originalMinor: 2000n,
          originalCurrency: "EUR",
          projectMinor: 2000n,
          baseMinor: 8000n,
          categoryId: null,
          occurredOn: "2026-06-12",
          label: "Zwrot kaucji",
          scenarioFx: null,
        },
        {
          id: crypto.randomUUID(),
          partKind: "planned_expense",
          originalMinor: 50000n,
          originalCurrency: "CZK",
          projectMinor: null,
          baseMinor: null,
          categoryId: null,
          occurredOn: "2026-06-20",
          label: "Kolacja",
          scenarioFx: { n: 1n, d: 25n, source: "scenario:user" },
        },
        {
          id: crypto.randomUUID(),
          partKind: "expected_refund",
          originalMinor: 1000n,
          originalCurrency: "EUR",
          projectMinor: null,
          baseMinor: null,
          categoryId: null,
          occurredOn: "2026-06-25",
          label: "Zwrot ubezpieczenia",
          scenarioFx: null,
        },
      ],
    });

    expect(statusRes.complete).toBe(true);
    expect(statusRes.missing).toEqual([]);
    const v: ProjectStatus = statusRes.value!;
    expect(v.spent).toBe(20000n);
    expect(v.received).toBe(2000n);
    expect(v.planned).toBe(2000n);
    expect(v.expected).toBe(1000n);
    expect(v.remaining).toBe(200000n - 20000n + 2000n);
    expect(v.estimate).toBe(20000n + 2000n - 2000n - 1000n);
    expect(v.baseSpent).toBe(80000n);

    // Missing FX on a planned foreign-currency item MUST return complete: false, value: null (never silently 0n!)
    const missingFxRes = computeProjectStatus({
      budgetMinor: 200000n,
      projectCurrency: "EUR",
      baseCurrency: "PLN",
      parts: [
        {
          id: "00000000-0000-4000-8000-000000000099",
          partKind: "planned_expense",
          originalMinor: 10000n,
          originalCurrency: "CHF",
          projectMinor: null,
          baseMinor: null,
          categoryId: null,
          occurredOn: "2026-06-20",
          label: "Kolejka w Szwajcarii",
          scenarioFx: null,
        },
      ],
    });
    expect(missingFxRes.complete).toBe(false);
    expect(missingFxRes.value).toBeNull();
    expect(missingFxRes.missing.some((m) => m.includes("CHF/EUR"))).toBe(true);
  });

  it("tracks 3-currency trip budget (200000n EUR, 40000n PLN @ 4, 250000n CZK @ 25 -> 20000n EUR / 80000n PLN / remaining 180000n), preserves cashflow/balance/annual/asset history, enforces 409/404/split/void/rollback guards, and integrates with forecast", async () => {
    const fxProvider = createStaticFxProvider();
    const app = await buildServer({
      logger: false,
      verifyMigrations: false,
      scopePool: appPool,
      workerPool,
      authOptions: buildAuthOptions(),
      keyring,
      fxOptions: {
        country: "PL",
        nbpProvider: fxProvider,
        ecbProvider: fxProvider,
      },
      jobs: false,
    });
    await app.ready();

    try {
      const alice = await signUpUser(app, "alice");
      const bob = await signUpUser(app, "bob");

      // 1. Fresh workspace has projects disabled -> 403 MODULE_DISABLED
      const gatedRes = await app.inject({
        method: "GET",
        url: "/api/v1/projects",
        headers: {
          cookie: alice.jar.header(),
          "x-workspace-id": alice.workspaceId,
        },
      });
      expect(gatedRes.statusCode).toBe(403);
      expect((gatedRes.json() as { code: string }).code).toBe("MODULE_DISABLED");

      // Enable projects + subscriptions_cards + investments_net_worth for Alice & Bob
      for (const u of [alice, bob]) {
        const modRes = await app.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: mutatingHeaders(u),
          payload: {
            enabledModules: [
              "projects",
              "subscriptions_cards",
              "investments_net_worth",
            ],
          },
        });
        expect(modRes.statusCode, modRes.body).toBe(200);
      }

      // 2. Seed accounts, categories, property (asset_id), and ledger transactions for Alice
      const seed = await withScope(
        alice.ctx,
        async (tx) => {
          const plnAccRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Konto PLN', 'checking', 'PLN', 500000, '2026-01-01')
             RETURNING id`,
            [alice.ctx.workspace_id, alice.privateScopeId, alice.ctx.user_id],
          );
          const plnAccId = plnAccRes.rows[0]!.id;

          const czkAccRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Gotówka CZK', 'cash', 'CZK', 500000, '2026-01-01')
             RETURNING id`,
            [alice.ctx.workspace_id, alice.privateScopeId, alice.ctx.user_id],
          );
          const czkAccId = czkAccRes.rows[0]!.id;

          const travelCatRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Podróże', 'expense')
             RETURNING id`,
            [alice.ctx.workspace_id, alice.privateScopeId, alice.ctx.user_id],
          );
          const travelCatId = travelCatRes.rows[0]!.id;

          const foodCatRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Jedzenie', 'expense')
             RETURNING id`,
            [alice.ctx.workspace_id, alice.privateScopeId, alice.ctx.user_id],
          );
          const foodCatId = foodCatRes.rows[0]!.id;

          const propRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.properties (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_kind, name, currency, acquired_on, acquisition_cost_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'vehicle', 'Kamper', 'PLN', '2025-05-01', 15000000)
             RETURNING id`,
            [alice.ctx.workspace_id, alice.privateScopeId, alice.ctx.user_id],
          );
          const assetId = propRes.rows[0]!.id;

          const plnIdentity: Quote = {
            instrument: "PLN/PLN",
            currency: "PLN",
            value: { n: 1n, d: 1n },
            at: "2026-06-10T12:00:00.000Z",
            source: "identity",
            basis: "fixing",
          };
          const czkToPln: Quote = {
            instrument: "CZK/PLN",
            currency: "PLN",
            value: { n: 4n, d: 25n },
            at: "2026-06-11T12:00:00.000Z",
            source: "nbp:table_a",
            basis: "fixing",
          };

          // Trailing 3 months (Mar, Apr, May 2026): 30000n PLN / month baseline groceries
          for (const day of ["2026-03-10", "2026-04-10", "2026-05-10"] as const) {
            await post(
              tx,
              plnAccId,
              {
                sourceId: null,
                booked: day,
                occurred: day,
                amount: { minor: -30000n, currency: "PLN" },
                payee: "Biedronka",
                title: "Zakupy codzienne",
              },
              plnIdentity,
              { categoryId: foodCatId },
            );
          }

          // Extra one-off trip deposit in May 2026 (-90000n PLN) to verify forecast exclusion
          const mayTripTxId = await post(
            tx,
            plnAccId,
            {
              sourceId: null,
              booked: "2026-05-20",
              occurred: "2026-05-20",
              amount: { minor: -90000n, currency: "PLN" },
              payee: "Booking.com",
              title: "Zaliczka wyjazdowa",
            },
            plnIdentity,
            { categoryId: travelCatId },
          );

          // June normal groceries: -50000n PLN
          await post(
            tx,
            plnAccId,
            {
              sourceId: null,
              booked: "2026-06-05",
              occurred: "2026-06-05",
              amount: { minor: -50000n, currency: "PLN" },
              payee: "Lidl",
              title: "Zakupy czerwiec",
            },
            plnIdentity,
            { categoryId: foodCatId },
          );

          // Brief exact transactions:
          // 1) 40000n PLN paid by card
          const plnTripTxId = await post(
            tx,
            plnAccId,
            {
              sourceId: null,
              booked: "2026-06-10",
              occurred: "2026-06-10",
              amount: { minor: -40000n, currency: "PLN" },
              payee: "PKP Intercity",
              title: "Bilet Praga",
            },
            plnIdentity,
            { categoryId: travelCatId },
          );

          // 2) 250000n CZK paid in cash (frozen base = -40000n PLN at 4/25)
          const czkTripTxId = await post(
            tx,
            czkAccId,
            {
              sourceId: null,
              booked: "2026-06-11",
              occurred: "2026-06-11",
              amount: { minor: -250000n, currency: "CZK" },
              payee: "Hotel Praha",
              title: "Nocleg gotówka CZK",
            },
            czkToPln,
            { categoryId: travelCatId },
          );

          // 3) Split transaction (-60000n PLN = -40000n travel + -20000n food)
          const splitTxId = await post(
            tx,
            plnAccId,
            {
              sourceId: null,
              booked: "2026-06-12",
              occurred: "2026-06-12",
              amount: { minor: -60000n, currency: "PLN" },
              payee: "Decathlon",
              title: "Sprzęt i przekąski",
            },
            plnIdentity,
          );
          await split(tx, splitTxId, [
            { category: travelCatId, minor: -40000n, note: "Plecak" },
            { category: foodCatId, minor: -20000n, note: "Prowiant" },
          ]);
          const splitsRes = await tx.client.query<{ id: string; position: number }>(
            `SELECT id, position FROM public.splits
             WHERE transaction_id = $1::uuid
             ORDER BY position ASC`,
            [splitTxId],
          );

          // 4) Refund transaction (+8000n PLN)
          const refundTxId = await post(
            tx,
            plnAccId,
            {
              sourceId: null,
              booked: "2026-06-13",
              occurred: "2026-06-13",
              amount: { minor: 8000n, currency: "PLN" },
              payee: "PKP Intercity",
              title: "Zwrot za opóźnienie",
            },
            plnIdentity,
            { categoryId: travelCatId },
          );

          return {
            plnAccId,
            czkAccId,
            travelCatId,
            foodCatId,
            assetId,
            mayTripTxId,
            plnTripTxId,
            czkTripTxId,
            splitTxId,
            split0Id: splitsRes.rows[0]!.id,
            split1Id: splitsRes.rows[1]!.id,
            refundTxId,
          };
        },
        { pool: appPool },
      );

      // Snapshot balances & cashflow BEFORE creating any project
      const beforeSnapshot = await withScope(
        alice.ctx,
        async (tx) => {
          const plnBal = await balance(tx, seed.plnAccId, "2026-06-30");
          const czkBal = await balance(tx, seed.czkAccId, "2026-06-30");
          const juneReport = await report(
            tx,
            "mine",
            "2026-06-01",
            "2026-07-01",
            { balanceAsOf: "2026-06-30" },
          );
          const annual2026 = await yearlyBreakdown(tx, "mine", 2026, {
            balanceAsOf: "2026-06-30",
          });
          const propRow = await tx.client.query<{
            acquisition_cost_minor: string;
            revision: string;
          }>(
            `SELECT acquisition_cost_minor::text AS acquisition_cost_minor, revision::text AS revision
             FROM public.properties WHERE id = $1::uuid`,
            [seed.assetId],
          );
          return {
            plnBal,
            czkBal,
            juneExpense: juneReport.expense,
            annualExpense: annual2026.summary.expense,
            prop: propRow.rows[0]!,
          };
        },
        { pool: appPool },
      );

      // 3. POST /api/v1/projects (EUR 200000n budget, excludeTypical=true, assetId, category limit)
      const createProjRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: mutatingHeaders(alice),
        payload: {
          visibility: "private",
          name: "Wyjazd do Pragi",
          icon: "plane",
          color: "sky",
          startsOn: "2026-06-01",
          endsOn: "2026-06-30",
          currency: "EUR",
          budgetMinor: "200000",
          status: "active",
          assetId: seed.assetId,
          excludeTypical: true,
          limits: [{ categoryId: seed.travelCatId, limitMinor: "15000" }],
        },
      });
      expect(createProjRes.statusCode, createProjRes.body).toBe(201);
      const createdProject = (
        createProjRes.json() as {
          project: { id: string; revision: string; currency: string; budgetMinor: string };
        }
      ).project;
      expect(createdProject.currency).toBe("EUR");
      expect(createdProject.budgetMinor).toBe("200000");

      // 4. Allocate 40000n PLN (@ 4 PLN/EUR = 10000n EUR, 40000n PLN base)
      const part1Res = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${createdProject.id}/parts`,
        headers: mutatingHeaders(alice),
        payload: {
          partKind: "expense",
          transactionId: seed.plnTripTxId,
          minor: "40000",
        },
      });
      expect(part1Res.statusCode, part1Res.body).toBe(201);
      const part1 = (
        part1Res.json() as {
          part: {
            projectMinor: string;
            baseMinor: string;
            projectFxN: string;
            projectFxD: string;
            baseFxN: string;
            baseFxD: string;
          };
        }
      ).part;
      expect(part1.projectMinor).toBe("10000");
      expect(part1.baseMinor).toBe("40000");

      // 5. Allocate 250000n CZK (@ 25 CZK/EUR = 10000n EUR, 40000n PLN base)
      const part2Res = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${createdProject.id}/parts`,
        headers: mutatingHeaders(alice),
        payload: {
          partKind: "expense",
          transactionId: seed.czkTripTxId,
          minor: "250000",
        },
      });
      expect(part2Res.statusCode, part2Res.body).toBe(201);
      const part2 = (
        part2Res.json() as {
          part: { projectMinor: string; baseMinor: string };
        }
      ).part;
      expect(part2.projectMinor).toBe("10000");
      expect(part2.baseMinor).toBe("40000");

      // 6. Verify EXACT brief math via getProjectStatus & GET /api/v1/projects/:id/status!
      const statusReport = await withScope(
        alice.ctx,
        (tx) => getProjectStatus(tx, createdProject.id, "2026-06-15"),
        { pool: appPool },
      );
      expect(statusReport.complete).toBe(true);
      expect(statusReport.currency).toBe("EUR");
      expect(statusReport.value!.spent).toBe(20000n);
      expect(statusReport.value!.baseSpent).toBe(80000n);
      expect(statusReport.value!.remaining).toBe(180000n);
      expect(statusReport.value!.estimate).toBe(20000n);

      const httpStatusRes = await app.inject({
        method: "GET",
        url: `/api/v1/projects/${createdProject.id}/status?asOf=2026-06-15`,
        headers: {
          cookie: alice.jar.header(),
          "x-workspace-id": alice.workspaceId,
        },
      });
      expect(httpStatusRes.statusCode, httpStatusRes.body).toBe(200);
      const httpStatus = httpStatusRes.json() as {
        report: {
          complete: boolean;
          currency: string;
          value: {
            spent: string;
            baseSpent: string;
            remaining: string;
            estimate: string;
          };
        };
        categoryOverruns: Array<{
          categoryId: string;
          limitMinor: string;
          netSpentMinor: string;
          overrunMinor: string;
          isOverrun: boolean;
        }>;
        topExpenses: Array<{ projectMinor: string }>;
      };
      expect(httpStatus.report.complete).toBe(true);
      expect(httpStatus.report.value.spent).toBe("20000");
      expect(httpStatus.report.value.baseSpent).toBe("80000");
      expect(httpStatus.report.value.remaining).toBe("180000");
      // Travel category limit was 15000 EUR, spent 20000 EUR -> overrun 5000 EUR!
      expect(httpStatus.categoryOverruns).toHaveLength(1);
      expect(httpStatus.categoryOverruns[0]!.isOverrun).toBe(true);
      expect(httpStatus.categoryOverruns[0]!.overrunMinor).toBe("5000");
      expect(httpStatus.topExpenses).toHaveLength(2);

      // 7. Verify typicalSpend (without vs with projects) AND unchanged cashflow, balance, annual sum & asset!
      const junePeriod: Period = { from: "2026-06-01", to: "2026-07-01" };
      const afterSnapshot = await withScope(
        alice.ctx,
        async (tx) => {
          const plnBal = await balance(tx, seed.plnAccId, "2026-06-30");
          const czkBal = await balance(tx, seed.czkAccId, "2026-06-30");
          const juneReport = await report(
            tx,
            "mine",
            "2026-06-01",
            "2026-07-01",
            { balanceAsOf: "2026-06-30" },
          );
          const annual2026 = await yearlyBreakdown(tx, "mine", 2026, {
            balanceAsOf: "2026-06-30",
          });
          const typWithout = await typicalSpend(tx, "mine", junePeriod, false);
          const typWith = await typicalSpend(tx, "mine", junePeriod, true);
          const propRow = await tx.client.query<{
            acquisition_cost_minor: string;
            revision: string;
          }>(
            `SELECT acquisition_cost_minor::text AS acquisition_cost_minor, revision::text AS revision
             FROM public.properties WHERE id = $1::uuid`,
            [seed.assetId],
          );
          return {
            plnBal,
            czkBal,
            juneExpense: juneReport.expense,
            annualExpense: annual2026.summary.expense,
            typWithout,
            typWith,
            prop: propRow.rows[0]!,
          };
        },
        { pool: appPool },
      );

      expect(afterSnapshot.plnBal).toEqual(beforeSnapshot.plnBal);
      expect(afterSnapshot.czkBal).toEqual(beforeSnapshot.czkBal);
      expect(afterSnapshot.juneExpense).toBe(beforeSnapshot.juneExpense);
      expect(afterSnapshot.annualExpense).toBe(beforeSnapshot.annualExpense);
      expect(afterSnapshot.prop).toEqual(beforeSnapshot.prop);

      expect(afterSnapshot.typWith.complete).toBe(true);
      expect(afterSnapshot.typWithout.complete).toBe(true);
      expect(afterSnapshot.typWith.value).toBe(beforeSnapshot.juneExpense);
      expect(afterSnapshot.typWithout.value).toBe(
        beforeSnapshot.juneExpense - 80000n,
      );

      // 8. Forecast exclusion & comparison variant
      const mayPartRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${createdProject.id}/parts`,
        headers: mutatingHeaders(alice),
        payload: {
          partKind: "expense",
          transactionId: seed.mayTripTxId,
          minor: "90000",
        },
      });
      expect(mayPartRes.statusCode, mayPartRes.body).toBe(201);

      const fcExcludedRes = await app.inject({
        method: "GET",
        url: "/api/v1/forecast?months=3&view=mine&asOf=2026-06-15&excludeTypicalProjects=true",
        headers: {
          cookie: alice.jar.header(),
          "x-workspace-id": alice.workspaceId,
        },
      });
      expect(fcExcludedRes.statusCode, fcExcludedRes.body).toBe(200);
      const fcExcluded = fcExcludedRes.json() as {
        excludeTypicalProjects: boolean;
        historyBasis: {
          monthlyVariableExpenseMinor: string | null;
          withProjectsMonthlyVariableExpenseMinor: string | null;
          excludedProjectExpenseMinor: string;
        };
      };
      // Trailing 3 months = Mar/Apr/May: 30000 * 3 = 90000 -> 30000/mo without project, (90000+90000)/3 = 60000/mo with project!
      expect(fcExcluded.excludeTypicalProjects).toBe(true);
      expect(fcExcluded.historyBasis.monthlyVariableExpenseMinor).toBe("30000");
      expect(fcExcluded.historyBasis.withProjectsMonthlyVariableExpenseMinor).toBe(
        "60000",
      );
      expect(fcExcluded.historyBasis.excludedProjectExpenseMinor).toBe("90000");

      const fcIncludedRes = await app.inject({
        method: "GET",
        url: "/api/v1/forecast?months=3&view=mine&asOf=2026-06-15&excludeTypicalProjects=false",
        headers: {
          cookie: alice.jar.header(),
          "x-workspace-id": alice.workspaceId,
        },
      });
      expect(fcIncludedRes.statusCode, fcIncludedRes.body).toBe(200);
      const fcIncluded = fcIncludedRes.json() as {
        excludeTypicalProjects: boolean;
        historyBasis: { monthlyVariableExpenseMinor: string | null };
      };
      expect(fcIncluded.excludeTypicalProjects).toBe(false);
      expect(fcIncluded.historyBasis.monthlyVariableExpenseMinor).toBe("60000");

      // 9. Over-allocation -> 409 (both on same project AND across a second project!)
      const overAllocSameRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${createdProject.id}/parts`,
        headers: mutatingHeaders(alice),
        payload: {
          partKind: "expense",
          transactionId: seed.plnTripTxId,
          minor: "1",
        },
      });
      expect(overAllocSameRes.statusCode).toBe(409);
      expect((overAllocSameRes.json() as { code: string }).code).toBe(
        "PROJECT_OVER_ALLOCATION",
      );

      // Second project trying to over-allocate the same transaction -> 409
      const proj2Res = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: mutatingHeaders(alice),
        payload: {
          visibility: "private",
          name: "Drugi projekt",
          currency: "EUR",
          budgetMinor: "50000",
          status: "planned",
          excludeTypical: false,
        },
      });
      expect(proj2Res.statusCode).toBe(201);
      const proj2Id = (proj2Res.json() as { project: { id: string } }).project.id;

      const overAllocCrossRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${proj2Id}/parts`,
        headers: mutatingHeaders(alice),
        payload: {
          partKind: "expense",
          transactionId: seed.plnTripTxId,
          minor: "100",
        },
      });
      expect(overAllocCrossRes.statusCode).toBe(409);
      expect((overAllocCrossRes.json() as { code: string }).code).toBe(
        "PROJECT_OVER_ALLOCATION",
      );

      // Split ownership mismatch -> 422; valid split allocation -> 201; exceeding split -> 409
      const badSplitRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${proj2Id}/parts`,
        headers: mutatingHeaders(alice),
        payload: {
          partKind: "expense",
          transactionId: seed.plnTripTxId,
          splitId: seed.split0Id,
          minor: "1000",
        },
      });
      expect(badSplitRes.statusCode).toBe(422);

      const goodSplitRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${proj2Id}/parts`,
        headers: mutatingHeaders(alice),
        payload: {
          partKind: "expense",
          transactionId: seed.splitTxId,
          splitId: seed.split0Id,
          minor: "40000",
        },
      });
      expect(goodSplitRes.statusCode, goodSplitRes.body).toBe(201);

      const overSplitRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${createdProject.id}/parts`,
        headers: mutatingHeaders(alice),
        payload: {
          partKind: "expense",
          transactionId: seed.splitTxId,
          splitId: seed.split0Id,
          minor: "1",
        },
      });
      expect(overSplitRes.statusCode).toBe(409);

      // Sign mismatch (positive refund tx as 'expense') -> 422; valid refund -> 201
      const badSignRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${proj2Id}/parts`,
        headers: mutatingHeaders(alice),
        payload: {
          partKind: "expense",
          transactionId: seed.refundTxId,
          minor: "8000",
        },
      });
      expect(badSignRes.statusCode).toBe(422);

      const goodRefundRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${proj2Id}/parts`,
        headers: mutatingHeaders(alice),
        payload: {
          partKind: "refund",
          transactionId: seed.refundTxId,
          minor: "8000",
        },
      });
      expect(goodRefundRes.statusCode, goodRefundRes.body).toBe(201);

      // 10. Foreign project -> 404 (Bob cannot read, patch, or allocate to Alice's project!)
      const foreignStatusRes = await app.inject({
        method: "GET",
        url: `/api/v1/projects/${createdProject.id}/status`,
        headers: {
          cookie: bob.jar.header(),
          "x-workspace-id": bob.workspaceId,
        },
      });
      expect(foreignStatusRes.statusCode).toBe(404);

      const foreignPatchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/projects/${createdProject.id}`,
        headers: mutatingHeaders(bob),
        payload: {
          revision: createdProject.revision,
          name: "Hacked",
        },
      });
      expect(foreignPatchRes.statusCode).toBe(404);

      const foreignPartRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${createdProject.id}/parts`,
        headers: mutatingHeaders(bob),
        payload: {
          partKind: "planned_expense",
          label: "Injected",
          occurredOn: "2026-06-20",
          minor: "1000",
          currency: "EUR",
        },
      });
      expect(foreignPartRes.statusCode).toBe(404);

      // 11. Planned expense + scenario FX update never mutates historical parts
      const plannedRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${proj2Id}/parts`,
        headers: mutatingHeaders(alice),
        payload: {
          partKind: "planned_expense",
          label: "Planowany nocleg",
          occurredOn: "2026-06-22",
          minor: "50000",
          currency: "CZK",
          scenarioFx: { rateN: "1", rateD: "25", source: "scenario:base" },
        },
      });
      expect(plannedRes.statusCode, plannedRes.body).toBe(201);
      const plannedPart = (
        plannedRes.json() as { part: { id: string; revision: string } }
      ).part;

      const updateScenarioRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/projects/${proj2Id}/parts/${plannedPart.id}`,
        headers: mutatingHeaders(alice),
        payload: {
          revision: plannedPart.revision,
          scenarioFx: { rateN: "1", rateD: "20", source: "scenario:stress" },
        },
      });
      expect(updateScenarioRes.statusCode, updateScenarioRes.body).toBe(200);

      // Verify historical spent/baseSpent on proj2 untouched while planned updated (50000 / 20 = 2500 EUR)
      const proj2Status = await withScope(
        alice.ctx,
        (tx) => getProjectStatus(tx, proj2Id, "2026-06-15"),
        { pool: appPool },
      );
      expect(proj2Status.complete).toBe(true);
      expect(proj2Status.value!.spent).toBe(10000n); // 40000 PLN @ 4 = 10000 EUR
      expect(proj2Status.value!.received).toBe(2000n); // 8000 PLN @ 4 = 2000 EUR
      expect(proj2Status.value!.planned).toBe(2500n); // 50000 CZK @ 20 = 2500 EUR
      expect(proj2Status.value!.remaining).toBe(50000n - 10000n + 2000n);
      expect(proj2Status.value!.estimate).toBe(10000n + 2500n - 2000n);

      // 12. PATCH /projects/:id revision conflict -> 409, valid revision -> 200
      const stalePatchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/projects/${createdProject.id}`,
        headers: mutatingHeaders(alice),
        payload: {
          revision: "999",
          status: "completed",
        },
      });
      expect(stalePatchRes.statusCode).toBe(409);

      const okPatchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/projects/${createdProject.id}`,
        headers: mutatingHeaders(alice),
        payload: {
          revision: createdProject.revision,
          status: "completed",
        },
      });
      expect(okPatchRes.statusCode, okPatchRes.body).toBe(200);

      // 13. Rollback blocker & direct void protection — ACTIVE EVEN AFTER DISABLING projects!
      const blockerMapBefore = await withScope(
        alice.ctx,
        (tx) => blockers(tx, [seed.plnTripTxId, seed.czkTripTxId]),
        { pool: appPool },
      );
      expect(blockerMapBefore.get(seed.plnTripTxId)).toContain(
        "LINKED_PROJECT_PART",
      );
      expect(blockerMapBefore.get(seed.czkTripTxId)).toContain(
        "LINKED_PROJECT_PART",
      );

      // Disable projects module
      const disableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(alice),
        payload: { enabledModules: [] },
      });
      expect(disableRes.statusCode).toBe(200);

      const blockerMapDisabled = await withScope(
        alice.ctx,
        (tx) => blockers(tx, [seed.plnTripTxId]),
        { pool: appPool },
      );
      expect(blockerMapDisabled.get(seed.plnTripTxId)).toContain(
        "LINKED_PROJECT_PART",
      );

      const txRevRow = await withScope(
        alice.ctx,
        (tx) =>
          tx.client.query<{ revision: string }>(
            `SELECT revision::text AS revision FROM public.transactions WHERE id = $1::uuid`,
            [seed.plnTripTxId],
          ),
        { pool: appPool },
      );
      const voidRes = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${seed.plnTripTxId}/void`,
        headers: mutatingHeaders(alice),
        payload: { revision: txRevRow.rows[0]!.revision },
      });
      expect(voidRes.statusCode).toBe(409);
      expect((voidRes.json() as { code: string }).code).toBe(
        "LINKED_PROJECT_PART",
      );

      // Direct PATCH shrinking below allocated project_parts also returns 409 LINKED_PROJECT_PART
      const shrinkRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/transactions/${seed.plnTripTxId}`,
        headers: mutatingHeaders(alice),
        payload: {
          revision: txRevRow.rows[0]!.revision,
          amountMinor: "-10000",
        },
      });
      expect(shrinkRes.statusCode).toBe(409);
      expect((shrinkRes.json() as { code: string }).code).toBe(
        "LINKED_PROJECT_PART",
      );

      // Re-enable projects for export/restore round-trip
      const reenableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(alice),
        payload: { enabledModules: ["projects"] },
      });
      expect(reenableRes.statusCode).toBe(200);

      // 14. Export / Restore round-trip + tampered voided project_part rejection
      const exportNames = EXPORTABLE_TABLES.map((t) => t.tableName);
      const restoreNames = RESTORE_SECTIONS.map((s) => s.tableName);
      for (const tbl of [
        "projects",
        "project_limits",
        "project_parts",
        "project_documents",
      ]) {
        expect(exportNames).toContain(tbl);
        expect(restoreNames).toContain(tbl);
      }

      const exportedZip = await collectZipBytes(
        exportAll(alice.ctx, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
        }),
      );

      const charlie = await signUpUser(app, "charlie-restore");
      const restorePlan = await planRestore(charlie.ctx, exportedZip, {
        pool: appPool,
      });
      expect(restorePlan.counts.projects).toBe(2);
      expect(restorePlan.counts.project_limits).toBe(1);
      expect(restorePlan.counts.project_parts).toBeGreaterThanOrEqual(6);

      await withScope(
        charlie.ctx,
        (tx) =>
          restoreArchive(tx, charlie.ctx, exportedZip, restorePlan.digest, {
            keyring,
          }),
        { pool: appPool },
      );

      const restoredStatus = await withScope(
        charlie.ctx,
        async (tx) => {
          const prRes = await tx.client.query<{ id: string }>(
            `SELECT id FROM public.projects WHERE name = 'Wyjazd do Pragi' LIMIT 1`,
          );
          expect(prRes.rows).toHaveLength(1);
          return getProjectStatus(tx, prRes.rows[0]!.id, "2026-06-15");
        },
        { pool: appPool },
      );
      expect(restoredStatus.complete).toBe(true);
      // Includes 40000n PLN (10000n EUR) + 250000n CZK (10000n EUR) + 90000n PLN May deposit (22500n EUR)
      expect(restoredStatus.value!.spent).toBe(42500n);
      expect(restoredStatus.value!.baseSpent).toBe(170000n);

      // Tamper archive: mark a transaction linked by project_parts as voided -> restore must reject!
      const reader = new ZipReader(new Uint8ArrayReader(exportedZip));
      const entries = await reader.getEntries();
      const files = new Map<string, Uint8Array>();
      for (const entry of entries) {
        if (!entry.directory && typeof entry.getData === "function") {
          files.set(entry.filename, await entry.getData(new Uint8ArrayWriter()));
        }
      }
      await reader.close();

      const txsJson = JSON.parse(
        Buffer.from(files.get("transactions.json")!).toString("utf8"),
      ) as Array<Record<string, unknown>>;
      const partsJson = JSON.parse(
        Buffer.from(files.get("project_parts.json")!).toString("utf8"),
      ) as Array<Record<string, unknown>>;
      const linkedTxId = String(
        partsJson.find((p) => typeof p.transaction_id === "string")!
          .transaction_id,
      );
      for (const t of txsJson) {
        if (String(t.id) === linkedTxId) {
          t.status = "voided";
          t.voided_at = "2026-06-14T10:00:00.000Z";
        }
      }
      const nextTxBytes = new Uint8Array(
        Buffer.from(JSON.stringify(txsJson, null, 2), "utf8"),
      );
      files.set("transactions.json", nextTxBytes);
      const manifestJson = JSON.parse(
        Buffer.from(files.get("manifest.json")!).toString("utf8"),
      ) as {
        files: Array<{ path: string; sha256: string; bytes: number }>;
      };
      for (const f of manifestJson.files) {
        if (f.path === "transactions.json") {
          f.sha256 = crypto.createHash("sha256").update(nextTxBytes).digest("hex");
          f.bytes = nextTxBytes.byteLength;
        }
      }
      files.set(
        "manifest.json",
        new Uint8Array(Buffer.from(JSON.stringify(manifestJson, null, 2), "utf8")),
      );

      const writer = new ZipWriter(new Uint8ArrayWriter());
      for (const [name, data] of files.entries()) {
        await writer.add(name, new Uint8ArrayReader(data));
      }
      const tamperedZip = await writer.close();

      const dave = await signUpUser(app, "dave-tampered");
      await expect(
        planRestore(dave.ctx, tamperedZip, {
          pool: appPool,
        }),
      ).rejects.toMatchObject({
        code: "ARCHIVE_VOIDED_LINKED_TRANSACTION",
        details: { table: "project_parts" },
      });

      // 15. OpenAPI parity, EN/PL locale parity & UI lazy-loading guard
      const repoRoot = path.resolve(import.meta.dirname, "../..");
      const committedOpenApi = await fs.readFile(
        path.join(repoRoot, "packages/contracts/openapi.json"),
        "utf8",
      );
      const generatedOpenApi = buildOpenApiDocument();
      expect(serializeOpenApiDocument(generatedOpenApi)).toBe(committedOpenApi);

      const liveOpenApiRes = await app.inject({
        method: "GET",
        url: "/api/v1/openapi.json",
        headers: {
          cookie: alice.jar.header(),
          "x-workspace-id": alice.workspaceId,
        },
      });
      expect(liveOpenApiRes.statusCode).toBe(200);
      expect(liveOpenApiRes.json()).toEqual(generatedOpenApi);

      assertM3v2Namespaces();
      const enDay0 = loadWebLocaleNamespaces("en").day0 as {
        day0: { rollback: { reasons: Record<string, string> } };
      };
      const plDay0 = loadWebLocaleNamespaces("pl").day0 as {
        day0: { rollback: { reasons: Record<string, string> } };
      };
      expect(enDay0.day0.rollback.reasons.LINKED_PROJECT_PART).toBeTruthy();
      expect(plDay0.day0.rollback.reasons.LINKED_PROJECT_PART).toBeTruthy();

      const mainSrc = await fs.readFile(
        path.join(repoRoot, "apps/web/src/main.tsx"),
        "utf8",
      );
      expect(mainSrc).toContain('import("./features/Projects.js")');
      expect(mainSrc).toContain('ensureNamespacesLoaded(["projects"])');
    } finally {
      await app.close();
    }
  }, 60_000);

  it("enforces review regression invariants: clears stale scenario FX on currency change, reuses frozen txSnapshot offline when projectCurrency === baseCurrency, skips external FX on voided/balance_adjustment txs, surfaces cached FX in report.sources and planned parts, validates QuickEntry scope/error guards, and prevents forecast double-counting of already-excluded recurring transactions", async () => {
    let externalFxCalls = 0;
    let allowExternalFx = false;
    const staticFallback = createStaticFxProvider();
    const rejectingFxProvider: PriceProvider = {
      async spot(instrument, currency) {
        externalFxCalls += 1;
        if (!allowExternalFx) {
          throw new Error("OFFLINE_FX_SHOULD_NOT_BE_CALLED");
        }
        return staticFallback.spot(instrument, currency);
      },
      async history(instrument, currency, from, to) {
        externalFxCalls += 1;
        if (!allowExternalFx) {
          throw new Error("OFFLINE_FX_SHOULD_NOT_BE_CALLED");
        }
        return staticFallback.history(instrument, currency, from, to);
      },
    };

    const app = await buildServer({
      logger: false,
      verifyMigrations: false,
      scopePool: appPool,
      workerPool,
      authOptions: buildAuthOptions(),
      keyring,
      fxOptions: {
        country: "PL",
        nbpProvider: rejectingFxProvider,
        ecbProvider: rejectingFxProvider,
      },
      jobs: false,
    });
    await app.ready();

    try {
      const eve = await signUpUser(app, "eve-review");

      // Enable projects + subscriptions_cards
      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(eve),
        payload: { enabledModules: ["projects", "subscriptions_cards"] },
      });
      expect(modRes.statusCode).toBe(200);

      // Seed PLN & CZK accounts + transactions with frozen fx_snapshot + voided + balance_adjustment
      const seed = await withScope(
        eve.ctx,
        async (tx) => {
          const plnAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Konto PLN', 'checking', 'PLN', 1000000, '2026-01-01')
               RETURNING id`,
              [eve.ctx.workspace_id, eve.privateScopeId, eve.ctx.user_id],
            )
          ).rows[0]!.id;

          const czkAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Konto CZK', 'cash', 'CZK', 500000, '2026-01-01')
               RETURNING id`,
              [eve.ctx.workspace_id, eve.privateScopeId, eve.ctx.user_id],
            )
          ).rows[0]!.id;

          const plnIdentity: Quote = {
            instrument: "PLN/PLN",
            currency: "PLN",
            value: { n: 1n, d: 1n },
            at: "2026-05-10T12:00:00.000Z",
            source: "identity",
            basis: "fixing",
          };
          const czkToPln: Quote = {
            instrument: "CZK/PLN",
            currency: "PLN",
            value: { n: 4n, d: 25n },
            at: "2026-06-11T12:00:00.000Z",
            source: "nbp:table_a",
            basis: "fixing",
          };

          // Foreign CZK tx with frozen fx_snapshot (CZK -> PLN @ 4/25 = -16000n PLN)
          const czkTxId = await post(
            tx,
            czkAcc,
            {
              sourceId: null,
              booked: "2026-06-11",
              occurred: "2026-06-11",
              amount: { minor: -100000n, currency: "CZK" },
              payee: "Praha Hotel",
              title: "Nocleg CZK",
            },
            czkToPln,
          );

          // Voided foreign CZK tx (for skipping external FX test)
          const voidedCzkTxId = await post(
            tx,
            czkAcc,
            {
              sourceId: null,
              booked: "2026-06-12",
              occurred: "2026-06-12",
              amount: { minor: -50000n, currency: "CZK" },
              payee: "Cancelled Booking",
              title: "Anulowane",
            },
            czkToPln,
          );
          await tx.client.query(
            `UPDATE public.transactions
             SET status = 'voided', voided_at = now(), revision = revision + 1
             WHERE id = $1::uuid`,
            [voidedCzkTxId],
          );

          // Balance adjustment foreign CZK tx (for skipping external FX test)
          const balAdjCzkTxId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.transactions (
                 workspace_id, scope_id, owner_user_id, visibility,
                 account_id, booked_on, occurred_on, amount_minor, currency,
                 payee, title, source, status, posting_kind, adjustment_reason
               )
               VALUES (
                 $1::uuid, $2::uuid, $3::uuid, 'private',
                 $4::uuid, DATE '2026-06-12', DATE '2026-06-12', -25000, 'CZK',
                 'Balance Adjust', 'Korekta salda', 'manual', 'posted',
                 'balance_adjustment', 'Reconcile CZK cash'
               )
               RETURNING id`,
              [eve.ctx.workspace_id, eve.privateScopeId, eve.ctx.user_id, czkAcc],
            )
          ).rows[0]!.id;

          // Trailing 3 months variable groceries: -30000n in Mar, Apr, May = 90000n
          for (const day of ["2026-03-10", "2026-04-10", "2026-05-10"] as const) {
            await post(
              tx,
              plnAcc,
              {
                sourceId: null,
                booked: day,
                occurred: day,
                amount: { minor: -30000n, currency: "PLN" },
                payee: "Lidl",
                title: "Zakupy",
              },
              plnIdentity,
            );
          }

          // May non-recurring trip expense (-60000n) -> will be excluded by project
          const mayTripTxId = await post(
            tx,
            plnAcc,
            {
              sourceId: null,
              booked: "2026-05-12",
              occurred: "2026-05-12",
              amount: { minor: -60000n, currency: "PLN" },
              payee: "Hotel Deposit",
              title: "Zaliczka wyjazd",
            },
            plnIdentity,
          );

          // May Spotify subscription charge (-5000n) -> ALREADY excluded by active subscription
          const maySubTxId = await post(
            tx,
            plnAcc,
            {
              sourceId: null,
              booked: "2026-05-14",
              occurred: "2026-05-14",
              amount: { minor: -5000n, currency: "PLN" },
              payee: "Spotify",
              title: "Spotify Duo",
            },
            plnIdentity,
          );

          // May prepaid insurance charge (-12000n) linked to persisted flow_occurrence -> ALREADY excluded by excludedTransactionIds
          const mayOccTxId = await post(
            tx,
            plnAcc,
            {
              sourceId: null,
              booked: "2026-05-18",
              occurred: "2026-05-18",
              amount: { minor: -12000n, currency: "PLN" },
              payee: "PZU",
              title: "Ubezpieczenie podróży",
            },
            plnIdentity,
          );

          const sfRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.scheduled_flows (
               workspace_id, scope_id, owner_user_id, visibility,
               kind, label, amount_minor, currency, cadence,
               start_on, status
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'expense', 'Roczne ubezpieczenie', 12000, 'PLN', 'yearly',
               DATE '2026-05-18', 'active'
             )
             RETURNING id`,
            [eve.ctx.workspace_id, eve.privateScopeId, eve.ctx.user_id],
          );
          await tx.client.query(
            `INSERT INTO public.flow_occurrences (
               workspace_id, scope_id, owner_user_id, visibility,
               occurrence_key, due_on, amount_minor, currency, state,
               scheduled_flow_id, transaction_id
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'review-occ:2026-05-18', DATE '2026-05-18', -12000, 'PLN', 'paid',
               $4::uuid, $5::uuid
             )`,
            [
              eve.ctx.workspace_id,
              eve.privateScopeId,
              eve.ctx.user_id,
              sfRes.rows[0]!.id,
              mayOccTxId,
            ],
          );

          return {
            plnAcc,
            czkAcc,
            czkTxId,
            voidedCzkTxId,
            balAdjCzkTxId,
            mayTripTxId,
            maySubTxId,
            mayOccTxId,
          };
        },
        { pool: appPool },
      );

      // Create active monthly Spotify subscription via API
      const pmRes = await app.inject({
        method: "POST",
        url: "/api/v1/payment-methods",
        headers: mutatingHeaders(eve),
        payload: {
          accountId: seed.plnAcc,
          label: "Eve Visa",
          kind: "virtual",
          last4: "1234",
        },
      });
      expect(pmRes.statusCode).toBe(201);
      const pmId = (pmRes.json() as { paymentMethod: { id: string } })
        .paymentMethod.id;
      const subRes = await app.inject({
        method: "POST",
        url: "/api/v1/subscriptions",
        headers: mutatingHeaders(eve),
        payload: {
          paymentMethodId: pmId,
          payee: "Spotify",
          label: "Spotify Duo",
          amountMinor: "5000",
          currency: "PLN",
          cadence: "monthly",
          anchorDay: 14,
          nextDueOn: "2026-06-14",
          status: "active",
        },
      });
      expect(subRes.statusCode).toBe(201);

      // ---- Finding #1: updateProjectPart currency changes & stale scenario_fx ----
      const eurProjRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: mutatingHeaders(eve),
        payload: {
          visibility: "private",
          name: "EUR Trip Review",
          currency: "EUR",
          budgetMinor: "100000",
          status: "active",
        },
      });
      expect(eurProjRes.statusCode).toBe(201);
      const eurProjId = (eurProjRes.json() as { project: { id: string } })
        .project.id;

      const plannedAddRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${eurProjId}/parts`,
        headers: mutatingHeaders(eve),
        payload: {
          partKind: "planned_expense",
          label: "Hotel CZK",
          occurredOn: "2026-06-20",
          minor: "25000",
          currency: "CZK",
          scenarioFx: { rateN: "1", rateD: "25", source: "scenario:czk" },
        },
      });
      expect(plannedAddRes.statusCode).toBe(201);
      const plannedPart = (
        plannedAddRes.json() as {
          part: {
            id: string;
            revision: string;
            projectMinor: string | null;
            scenarioFxSource: string | null;
          };
        }
      ).part;
      expect(plannedPart.projectMinor).toBe("1000");
      expect(plannedPart.scenarioFxSource).toBe("scenario:czk");

      // 1a. Change currency CZK -> USD without scenarioFx -> MUST clear scenario_fx & set projectMinor=null (never convert USD at 1/25!)
      const toUsdRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/projects/${eurProjId}/parts/${plannedPart.id}`,
        headers: mutatingHeaders(eve),
        payload: {
          revision: plannedPart.revision,
          currency: "USD",
        },
      });
      expect(toUsdRes.statusCode).toBe(200);
      const usdPart = (
        toUsdRes.json() as {
          part: {
            revision: string;
            originalCurrency: string;
            projectMinor: string | null;
            scenarioFxN: string | null;
            scenarioFxD: string | null;
            scenarioFxSource: string | null;
          };
        }
      ).part;
      expect(usdPart.originalCurrency).toBe("USD");
      expect(usdPart.scenarioFxN).toBeNull();
      expect(usdPart.scenarioFxD).toBeNull();
      expect(usdPart.scenarioFxSource).toBeNull();
      expect(usdPart.projectMinor).toBeNull();

      // 1b. Set currency back to CZK with scenarioFx 1/25, then change currency CZK -> EUR (project currency) without scenarioFx -> MUST succeed (200), clear scenarioFx, and set identity projectMinor === "25000"!
      const backToCzkRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/projects/${eurProjId}/parts/${plannedPart.id}`,
        headers: mutatingHeaders(eve),
        payload: {
          revision: usdPart.revision,
          currency: "CZK",
          scenarioFx: { rateN: "1", rateD: "25", source: "scenario:czk" },
        },
      });
      expect(backToCzkRes.statusCode).toBe(200);
      const czkPart2 = (backToCzkRes.json() as { part: { revision: string } }).part;

      const toEurRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/projects/${eurProjId}/parts/${plannedPart.id}`,
        headers: mutatingHeaders(eve),
        payload: {
          revision: czkPart2.revision,
          currency: "EUR",
        },
      });
      expect(toEurRes.statusCode).toBe(200);
      const eurPart = (
        toEurRes.json() as {
          part: {
            revision: string;
            originalCurrency: string;
            projectMinor: string | null;
            scenarioFxN: string | null;
            scenarioFxD: string | null;
            scenarioFxSource: string | null;
          };
        }
      ).part;
      expect(eurPart.originalCurrency).toBe("EUR");
      expect(eurPart.scenarioFxN).toBeNull();
      expect(eurPart.scenarioFxD).toBeNull();
      expect(eurPart.scenarioFxSource).toBeNull();
      expect(eurPart.projectMinor).toBe("25000");

      // 1c. Explicitly passing a non-1:1 scenarioFx for EUR/EUR still fails with 422 INVALID_IDENTITY_RATIO
      const badIdentityRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/projects/${eurProjId}/parts/${plannedPart.id}`,
        headers: mutatingHeaders(eve),
        payload: {
          revision: eurPart.revision,
          currency: "EUR",
          scenarioFx: { rateN: "1", rateD: "25", source: "scenario:bad" },
        },
      });
      expect(badIdentityRes.statusCode).toBe(422);
      expect((badIdentityRes.json() as { code: string }).code).toBe(
        "INVALID_IDENTITY_RATIO",
      );

      // ---- Finding #3: Cached FX quotes recorded in report.sources & surfaced on planned parts ----
      await adminPool.query(
        `INSERT INTO public.market_quotes (
           source, table_number, instrument, currency,
           effective_day, basis, value_n, value_d, quoted_at
         )
         VALUES (
           'ecb:cached_review', 'REV-001', 'USD/EUR', 'EUR',
           DATE '2026-06-10', 'fixing', 9::numeric(78,0), 10::numeric(78,0),
           TIMESTAMPTZ '2026-06-10T14:00:00Z'
         )
         ON CONFLICT DO NOTHING`,
      );

      const usdPlannedRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${eurProjId}/parts`,
        headers: mutatingHeaders(eve),
        payload: {
          partKind: "planned_expense",
          label: "Car rental USD",
          occurredOn: "2026-06-22",
          minor: "10000",
          currency: "USD",
        },
      });
      expect(usdPlannedRes.statusCode).toBe(201);
      const usdPlannedId = (usdPlannedRes.json() as { part: { id: string } }).part.id;

      const eurStatusRes = await app.inject({
        method: "GET",
        url: `/api/v1/projects/${eurProjId}/status?asOf=2026-06-15`,
        headers: {
          cookie: eve.jar.header(),
          "x-workspace-id": eve.workspaceId,
        },
      });
      expect(eurStatusRes.statusCode).toBe(200);
      const eurStatusBody = eurStatusRes.json() as {
        report: {
          complete: boolean;
          value: { planned: string } | null;
          sources: Array<{ id: string; day: string; version: string }>;
        };
        parts: Array<{
          id: string;
          projectMinor: string | null;
          projectFxN: string | null;
          projectFxD: string | null;
          projectFxSource: string | null;
          projectFxAsOf: string | null;
          scenarioFxSource: string | null;
        }>;
      };
      expect(eurStatusBody.report.complete).toBe(true);
      // 25000 EUR (from eurPart) + 9000 EUR (10000 USD @ 9/10 cached fixing) = 34000 EUR
      expect(eurStatusBody.report.value!.planned).toBe("34000");
      expect(eurStatusBody.report.sources).toContainEqual({
        id: "fx:ecb:cached_review",
        day: "2026-06-10",
        version: "cached",
      });
      const surfacedUsdPart = eurStatusBody.parts.find((p) => p.id === usdPlannedId)!;
      expect(surfacedUsdPart.projectMinor).toBe("9000");
      expect(surfacedUsdPart.projectFxN).toBe("9");
      expect(surfacedUsdPart.projectFxD).toBe("10");
      expect(surfacedUsdPart.projectFxSource).toBe("ecb:cached_review");
      expect(surfacedUsdPart.projectFxAsOf).toBe("2026-06-10");
      expect(surfacedUsdPart.scenarioFxSource).toBeNull();

      // ---- Finding #2: Frozen txSnapshot reused offline when projectCurrency === baseCurrency + skip external FX for voided/balance_adjustment ----
      const plnProjRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: mutatingHeaders(eve),
        payload: {
          visibility: "private",
          name: "PLN Project (Same as Base)",
          currency: "PLN",
          budgetMinor: "500000",
          status: "active",
          excludeTypical: true,
        },
      });
      expect(plnProjRes.statusCode).toBe(201);
      const plnProjId = (plnProjRes.json() as { project: { id: string } })
        .project.id;

      // Allocate foreign CZK tx WITHOUT supplying projectFx/baseFx -> MUST reuse frozen txSnapshot offline (0 external FX calls)
      const offlineAllocRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${plnProjId}/parts`,
        headers: mutatingHeaders(eve),
        payload: {
          partKind: "expense",
          transactionId: seed.czkTxId,
          minor: "100000",
        },
      });
      expect(offlineAllocRes.statusCode).toBe(201);
      expect(externalFxCalls).toBe(0);
      const offlinePart = (
        offlineAllocRes.json() as {
          part: {
            projectMinor: string | null;
            baseMinor: string | null;
            projectFxN: string | null;
            projectFxD: string | null;
            projectFxSource: string | null;
            baseFxN: string | null;
            baseFxD: string | null;
            baseFxSource: string | null;
          };
        }
      ).part;
      expect(offlinePart.projectMinor).toBe("16000");
      expect(offlinePart.baseMinor).toBe("16000");
      expect(offlinePart.projectFxN).toBe("4");
      expect(offlinePart.projectFxD).toBe("25");
      expect(offlinePart.projectFxSource).toBe("nbp:table_a");
      expect(offlinePart.baseFxN).toBe("4");
      expect(offlinePart.baseFxD).toBe("25");
      expect(offlinePart.baseFxSource).toBe("nbp:table_a");

      // Voided & balance_adjustment foreign txs on EUR project -> MUST reject with 409/422 and ZERO external FX calls!
      const voidedAllocRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${eurProjId}/parts`,
        headers: mutatingHeaders(eve),
        payload: {
          partKind: "expense",
          transactionId: seed.voidedCzkTxId,
          minor: "50000",
        },
      });
      expect(voidedAllocRes.statusCode).toBe(409);
      expect((voidedAllocRes.json() as { code: string }).code).toBe(
        "TRANSACTION_VOIDED",
      );
      expect(externalFxCalls).toBe(0);

      const balAdjAllocRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${eurProjId}/parts`,
        headers: mutatingHeaders(eve),
        payload: {
          partKind: "expense",
          transactionId: seed.balAdjCzkTxId,
          minor: "25000",
        },
      });
      expect(balAdjAllocRes.statusCode).toBe(422);
      expect((balAdjAllocRes.json() as { code: string }).code).toBe(
        "BALANCE_ADJUSTMENT_FORBIDDEN",
      );
      expect(externalFxCalls).toBe(0);

      // ---- Finding #5: forecast.ts MUST NOT double-count already-excluded subscription / occurrence txs in excludedProjectExpenseMinor ----
      for (const [txId, amt] of [
        [seed.mayTripTxId, "60000"],
        [seed.maySubTxId, "5000"],
        [seed.mayOccTxId, "12000"],
      ] as const) {
        const allocRes = await app.inject({
          method: "POST",
          url: `/api/v1/projects/${plnProjId}/parts`,
          headers: mutatingHeaders(eve),
          payload: {
            partKind: "expense",
            transactionId: txId,
            minor: amt,
          },
        });
        expect(allocRes.statusCode).toBe(201);
      }

      // Allow static FX fallback only now for forecast opening-balance valuation of CZK account
      allowExternalFx = true;

      const forecastExclRes = await app.inject({
        method: "GET",
        url: "/api/v1/forecast?months=3&view=mine&asOf=2026-06-15&excludeTypicalProjects=true",
        headers: {
          cookie: eve.jar.header(),
          "x-workspace-id": eve.workspaceId,
        },
      });
      expect(forecastExclRes.statusCode, forecastExclRes.body).toBe(200);
      const forecastExcl = forecastExclRes.json() as {
        historyBasis: {
          totalVariableExpenseMinor: string;
          monthlyVariableExpenseMinor: string | null;
          withProjectsMonthlyVariableExpenseMinor: string | null;
          excludedProjectExpenseMinor: string;
        };
      };

      const forecastInclRes = await app.inject({
        method: "GET",
        url: "/api/v1/forecast?months=3&view=mine&asOf=2026-06-15&excludeTypicalProjects=false",
        headers: {
          cookie: eve.jar.header(),
          "x-workspace-id": eve.workspaceId,
        },
      });
      expect(forecastInclRes.statusCode, forecastInclRes.body).toBe(200);
      const forecastIncl = forecastInclRes.json() as {
        historyBasis: {
          totalVariableExpenseMinor: string;
          monthlyVariableExpenseMinor: string | null;
        };
      };

      // Groceries (90000) + Trip (60000) = 150000; Spotify (5000) and PZU occurrence (12000) were ALREADY excluded from baseline!
      expect(forecastIncl.historyBasis.totalVariableExpenseMinor).toBe("150000");
      expect(forecastIncl.historyBasis.monthlyVariableExpenseMinor).toBe("50000");
      expect(forecastExcl.historyBasis.totalVariableExpenseMinor).toBe("90000");
      expect(forecastExcl.historyBasis.monthlyVariableExpenseMinor).toBe("30000");
      expect(
        forecastExcl.historyBasis.withProjectsMonthlyVariableExpenseMinor,
      ).toBe("50000");
      // Exact identity: excludedProjectExpenseMinor === withProjects - withoutExcluded (60000, NOT 77000!)
      expect(forecastExcl.historyBasis.excludedProjectExpenseMinor).toBe("60000");
      expect(
        BigInt(forecastIncl.historyBasis.totalVariableExpenseMinor) -
          BigInt(forecastExcl.historyBasis.totalVariableExpenseMinor),
      ).toBe(BigInt(forecastExcl.historyBasis.excludedProjectExpenseMinor));

      // ---- Finding #3 & #4 UI contract checks (Projects.tsx cachedTag + QuickEntry.tsx scope clearing & error handling) ----
      const repoRoot = path.resolve(import.meta.dirname, "../..");
      const projectsUiSrc = await fs.readFile(
        path.join(repoRoot, "apps/web/src/features/Projects.tsx"),
        "utf8",
      );
      expect(projectsUiSrc).toContain('t("projects.parts.cachedTag"');

      const quickEntrySrc = await fs.readFile(
        path.join(repoRoot, "apps/web/src/features/QuickEntry.tsx"),
        "utf8",
      );
      expect(quickEntrySrc).toContain("!scopedProjects.some");
      expect(quickEntrySrc).toContain("if (!partRes.ok)");
      expect(quickEntrySrc).toContain('t("projects.errors.quickAssignFailed")');
      expect(quickEntrySrc).toContain("setSavedNotice(false)");

      assertM3v2Namespaces();
    } finally {
      await app.close();
    }
  }, 60_000);

  it("hardens cross-model audit findings C2, C5, I2, I6, I7, I8, and I11 (repayment/write-off & asOf filtering, source provenance, frozen FX conflict, opposite-sign order independence, planned currency restore check, fallback denominator, and read:finance scope)", async () => {
    const app = await buildServer({
      logger: false,
      verifyMigrations: false,
      scopePool: appPool,
      workerPool,
      authOptions: buildAuthOptions(),
      keyring,
      jobs: false,
    });
    await app.ready();

    try {
      const u = await signUpUser(app, "audit-proj");
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(u),
        payload: { enabledModules: ["projects", "personal_loans"] },
      });
      expect(enableRes.statusCode, enableRes.body).toBe(200);

      const seed = await withScope(
        u.ctx,
        async (tx) => {
          const plnAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Audit PLN', 'checking', 'PLN', 1000000, '2026-01-01')
               RETURNING id`,
              [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
            )
          ).rows[0]!.id;
          const czkAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Audit CZK', 'cash', 'CZK', 500000, '2026-01-01')
               RETURNING id`,
              [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
            )
          ).rows[0]!.id;
          const catExp = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.categories (
                 workspace_id, scope_id, owner_user_id, visibility, name, kind
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'TripLodging', 'expense')
               RETURNING id`,
              [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
            )
          ).rows[0]!.id;
          const catRefundManual = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.categories (
                 workspace_id, scope_id, owner_user_id, visibility, name, kind
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'TaxRebate', 'expense')
               RETURNING id`,
              [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
            )
          ).rows[0]!.id;

          const idPln = (day: string): Quote => ({
            instrument: "PLN/PLN",
            currency: "PLN",
            value: { n: 1n, d: 1n },
            at: `${day}T12:00:00.000Z`,
            source: "identity",
            basis: "fixing",
          });
          const czkToPln: Quote = {
            instrument: "CZK/PLN",
            currency: "PLN",
            value: { n: 4n, d: 25n },
            at: "2026-06-11T12:00:00.000Z",
            source: "nbp:table_a",
            basis: "fixing",
          };

          // C2 transactions: -30000 on 2026-06-10, -10000 on 2026-06-20, +20000 repay on 2026-06-12
          const c2Exp1Tx = await post(
            tx,
            plnAcc,
            {
              sourceId: null,
              booked: "2026-06-10",
              occurred: "2026-06-10",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "Airbnb",
              title: "Shared Cabin",
            },
            idPln("2026-06-10"),
            { categoryId: catExp },
          );
          const c2FutureExpTx = await post(
            tx,
            plnAcc,
            {
              sourceId: null,
              booked: "2026-06-20",
              occurred: "2026-06-20",
              amount: { minor: -10000n, currency: "PLN" },
              payee: "Fuel",
              title: "Post-asOf Expense",
            },
            idPln("2026-06-20"),
            { categoryId: catExp },
          );
          const c2RepayTx = await post(
            tx,
            plnAcc,
            {
              sourceId: null,
              booked: "2026-06-12",
              occurred: "2026-06-12",
              amount: { minor: 20000n, currency: "PLN" },
              payee: "Friend Repay",
              title: "Cabin reimbursement",
            },
            idPln("2026-06-12"),
          );
          const c2WoExpTx = await post(
            tx,
            plnAcc,
            {
              sourceId: null,
              booked: "2026-06-10",
              occurred: "2026-06-10",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "Ski Pass",
              title: "Write-off test",
            },
            idPln("2026-06-10"),
          );

          // I6 / C5 foreign CZK tx
          const czkTx = await post(
            tx,
            czkAcc,
            {
              sourceId: null,
              booked: "2026-06-11",
              occurred: "2026-06-11",
              amount: { minor: -100000n, currency: "CZK" },
              payee: "Prague Hotel",
              title: "Frozen FX check",
            },
            czkToPln,
          );

          // I2 mixed whole+split fallback denominator tx: -10000 split into -6000 & -4000
          const mixDenomTx = await post(
            tx,
            plnAcc,
            {
              sourceId: null,
              booked: "2026-06-10",
              occurred: "2026-06-10",
              amount: { minor: -10000n, currency: "PLN" },
              payee: "MixedDenom",
              title: "Whole + split fallback",
            },
            idPln("2026-06-10"),
          );
          await split(tx, mixDenomTx, [
            { category: catExp, minor: -6000n, note: "Main 60%" },
            { category: catExp, minor: -4000n, note: "Rest 40%" },
          ]);
          const mixSplits = (
            await tx.client.query<{ id: string }>(
              "SELECT id FROM public.splits WHERE transaction_id = $1::uuid ORDER BY position ASC",
              [mixDenomTx],
            )
          ).rows;

          // I7 opposite-sign txs (-100 net with -300 expense & +200 refund splits)
          const makeOppTx = async (label: string) => {
            const txId = await post(
              tx,
              plnAcc,
              {
                sourceId: null,
                booked: "2026-06-11",
                occurred: "2026-06-11",
                amount: { minor: -100n, currency: "PLN" },
                payee: label,
                title: label,
              },
              idPln("2026-06-11"),
            );
            await split(tx, txId, [
              { category: catExp, minor: -300n, note: "Gross expense" },
              { category: catExp, minor: 200n, note: "Instant refund" },
            ]);
            const sp = (
              await tx.client.query<{ id: string }>(
                "SELECT id FROM public.splits WHERE transaction_id = $1::uuid ORDER BY position ASC",
                [txId],
              )
            ).rows;
            return { txId, expSplitId: sp[0]!.id, refSplitId: sp[1]!.id };
          };
          const oppA = await makeOppTx("OppOrderA");
          const oppB = await makeOppTx("OppOrderB");

          return {
            catExp,
            catRefundManual,
            c2Exp1Tx,
            c2FutureExpTx,
            c2RepayTx,
            c2WoExpTx,
            czkTx,
            mixDenomTx,
            mixMainSplitId: mixSplits[0]!.id,
            oppA,
            oppB,
          };
        },
        { pool: appPool },
      );

      // ---- C2: asOf filtering on actual parts, repayment & write-off dedup, manual expected_refund preservation, sources provenance ----
      const c2ProjRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: mutatingHeaders(u),
        payload: {
          visibility: "private",
          name: "C2 Cabin Trip",
          currency: "PLN",
          budgetMinor: "50000",
          status: "active",
        },
      });
      expect(c2ProjRes.statusCode).toBe(201);
      const c2ProjId = (c2ProjRes.json() as { project: { id: string } }).project.id;

      // Attach both 2026-06-10 (-30000) and 2026-06-20 (-10000) actual expense parts + independent categorized manual expected_refund (5000)
      for (const payload of [
        { partKind: "expense", transactionId: seed.c2Exp1Tx, minor: "30000" },
        { partKind: "expense", transactionId: seed.c2FutureExpTx, minor: "10000" },
      ]) {
        const r = await app.inject({
          method: "POST",
          url: `/api/v1/projects/${c2ProjId}/parts`,
          headers: mutatingHeaders(u),
          payload,
        });
        expect(r.statusCode, r.body).toBe(201);
      }
      const manualExpRefRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${c2ProjId}/parts`,
        headers: mutatingHeaders(u),
        payload: {
          partKind: "expected_refund",
          label: "Independent Tax Rebate",
          categoryId: seed.catRefundManual,
          occurredOn: "2026-06-25",
          minor: "5000",
          currency: "PLN",
        },
      });
      expect(manualExpRefRes.statusCode, manualExpRefRes.body).toBe(201);
      const manualExpRefId = (manualExpRefRes.json() as { part: { id: string } })
        .part.id;

      // Create 20000n expense claim on c2Exp1Tx
      const c2ClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(u),
        payload: {
          kind: "expense",
          transactionId: seed.c2Exp1Tx,
          partyAlias: "Kamil",
          principalMinor: "20000",
          ownMinor: "10000",
        },
      });
      expect(c2ClaimRes.statusCode, c2ClaimRes.body).toBe(201);
      const c2ClaimId = (c2ClaimRes.json() as { claims: Array<{ id: string }> })
        .claims[0]!.id;

      // Before repayment, asOf=2026-06-15: future 2026-06-20 actual expense excluded!
      const c2BeforeRes = await app.inject({
        method: "GET",
        url: `/api/v1/projects/${c2ProjId}/status?asOf=2026-06-15`,
        headers: { cookie: u.jar.header(), "x-workspace-id": u.workspaceId },
      });
      expect(c2BeforeRes.statusCode, c2BeforeRes.body).toBe(200);
      const c2Before = c2BeforeRes.json() as {
        report: {
          value: {
            spent: string;
            received: string;
            expected: string;
            estimate: string;
          };
          sources: Array<{ id: string }>;
        };
      };
      expect(c2Before.report.value.spent).toBe("30000");
      expect(c2Before.report.value.received).toBe("0");
      expect(c2Before.report.value.expected).toBe("25000"); // 20000 claim + 5000 manual categorized refund
      expect(c2Before.report.value.estimate).toBe("5000");
      expect(c2Before.report.sources.some((s) => s.id === `personal_loan:${c2ClaimId}`)).toBe(true);

      // Settle the 20000n claim via bank repayment on 2026-06-12
      const c2SettleRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(u),
        payload: {
          entries: [
            {
              day: "2026-06-12",
              kind: "bank",
              claimId: c2ClaimId,
              amountMinor: "20000",
              currency: "PLN",
              transactionId: seed.c2RepayTx,
            },
          ],
        },
      });
      expect(c2SettleRes.statusCode, c2SettleRes.body).toBe(201);
      const c2SettlementId = (
        c2SettleRes.json() as { settlements: Array<{ id: string }> }
      ).settlements[0]!.id;

      // As of 2026-06-11 (before repayment): still open & expected!
      const c2PreRepay = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, c2ProjId, "2026-06-11"),
        { pool: appPool },
      );
      expect(c2PreRepay.value?.received).toBe(0n);
      expect(c2PreRepay.value?.expected).toBe(25000n);
      expect(c2PreRepay.value?.estimate).toBe(5000n);

      // As of 2026-06-15 (after repayment, WITHOUT explicit refund project_part):
      const c2AfterRepay = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, c2ProjId, "2026-06-15"),
        { pool: appPool },
      );
      expect(c2AfterRepay.value?.spent).toBe(30000n);
      expect(c2AfterRepay.value?.received).toBe(20000n);
      expect(c2AfterRepay.value?.expected).toBe(5000n); // claim no longer expected; manual preserved!
      expect(c2AfterRepay.value?.estimate).toBe(5000n);
      expect(
        c2AfterRepay.sources.some((s) => s.id === `personal_settlement:${c2SettlementId}`),
      ).toBe(true);

      // Delete manual expected_refund and ALSO attach c2RepayTx as an explicit refund project_part -> MUST deduplicate (estimate = 10000, NEVER -10000!)
      const delManualRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/projects/${c2ProjId}/parts/${manualExpRefId}`,
        headers: mutatingHeaders(u),
      });
      expect(delManualRes.statusCode).toBe(204);
      const explicitRefundRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${c2ProjId}/parts`,
        headers: mutatingHeaders(u),
        payload: {
          partKind: "refund",
          transactionId: seed.c2RepayTx,
          minor: "20000",
        },
      });
      expect(explicitRefundRes.statusCode, explicitRefundRes.body).toBe(201);

      const c2Dedup = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, c2ProjId, "2026-06-15"),
        { pool: appPool },
      );
      expect(c2Dedup.value?.spent).toBe(30000n);
      expect(c2Dedup.value?.received).toBe(20000n);
      expect(c2Dedup.value?.expected).toBe(0n);
      expect(c2Dedup.value?.estimate).toBe(10000n);

      // Write-off check: 30000 expense + 20000 claim + 20000 write-off -> expected=0, received=0, estimate=30000!
      const woProjRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: mutatingHeaders(u),
        payload: {
          visibility: "private",
          name: "C2 WriteOff Project",
          currency: "PLN",
          budgetMinor: "50000",
        },
      });
      const woProjId = (woProjRes.json() as { project: { id: string } }).project.id;
      await app.inject({
        method: "POST",
        url: `/api/v1/projects/${woProjId}/parts`,
        headers: mutatingHeaders(u),
        payload: { partKind: "expense", transactionId: seed.c2WoExpTx, minor: "30000" },
      });
      const woClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(u),
        payload: {
          kind: "expense",
          transactionId: seed.c2WoExpTx,
          partyAlias: "Kamil",
          principalMinor: "20000",
          ownMinor: "10000",
        },
      });
      const woClaimId = (woClaimRes.json() as { claims: Array<{ id: string }> })
        .claims[0]!.id;
      const woSettleRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans/settlements",
        headers: mutatingHeaders(u),
        payload: {
          entries: [
            {
              day: "2026-06-12",
              kind: "write_off",
              claimId: woClaimId,
              amountMinor: "20000",
              currency: "PLN",
            },
          ],
        },
      });
      expect(woSettleRes.statusCode, woSettleRes.body).toBe(201);
      const woStatus = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, woProjId, "2026-06-15"),
        { pool: appPool },
      );
      expect(woStatus.value?.spent).toBe(30000n);
      expect(woStatus.value?.received).toBe(0n);
      expect(woStatus.value?.expected).toBe(0n);
      expect(woStatus.value?.estimate).toBe(30000n);

      // ---- I6 & C5: Conflicting manual FX override rejected on frozen txSnapshot + bookedOn mutation blocked ----
      const conflictFxRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${c2ProjId}/parts`,
        headers: mutatingHeaders(u),
        payload: {
          partKind: "expense",
          transactionId: seed.czkTx,
          minor: "100000",
          projectFx: {
            rateN: "1",
            rateD: "5",
            source: "manual:drift",
            asOf: "2026-06-11",
          },
        },
      });
      expect(conflictFxRes.statusCode, conflictFxRes.body).toBe(422);
      expect((conflictFxRes.json() as { code: string }).code).toBe(
        "FX_CONFLICTS_WITH_FROZEN_TRANSACTION",
      );

      // Attach czkTx cleanly reusing frozen snapshot, then try PATCH bookedOn -> 409 LINKED_PROJECT_PART
      const cleanCzkPartRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${c2ProjId}/parts`,
        headers: mutatingHeaders(u),
        payload: {
          partKind: "expense",
          transactionId: seed.czkTx,
          minor: "100000",
        },
      });
      expect(cleanCzkPartRes.statusCode, cleanCzkPartRes.body).toBe(201);
      const patchDateRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/transactions/${seed.czkTx}`,
        headers: mutatingHeaders(u),
        payload: { revision: "1", bookedOn: "2026-06-13" },
      });
      expect(patchDateRes.statusCode, patchDateRes.body).toBe(409);
      expect((patchDateRes.json() as { code: string }).code).toBe(
        "LINKED_PROJECT_PART",
      );

      // ---- I2: Mixed whole+split fallback proration denominator uses remaining (absTx - sumWholeOrig) ----
      const mixProjRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: mutatingHeaders(u),
        payload: {
          visibility: "private",
          name: "I2 Mix Denom",
          currency: "PLN",
          budgetMinor: "20000",
        },
      });
      const mixProjId = (mixProjRes.json() as { project: { id: string } }).project.id;
      await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(u),
        payload: {
          kind: "expense",
          transactionId: seed.mixDenomTx,
          partyAlias: "Kamil",
          principalMinor: "4000",
          ownMinor: "6000",
        },
      });
      // Allocate 4000 whole-tx + 6000 main split on same 10000 tx -> 1600 + 2400 = full 4000 expected (NOT 3040!)
      const mixWholeRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${mixProjId}/parts`,
        headers: mutatingHeaders(u),
        payload: {
          partKind: "expense",
          transactionId: seed.mixDenomTx,
          minor: "4000",
        },
      });
      expect(mixWholeRes.statusCode, mixWholeRes.body).toBe(201);
      const mixSplitRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${mixProjId}/parts`,
        headers: mutatingHeaders(u),
        payload: {
          partKind: "expense",
          transactionId: seed.mixDenomTx,
          splitId: seed.mixMainSplitId,
          minor: "6000",
        },
      });
      expect(mixSplitRes.statusCode, mixSplitRes.body).toBe(201);
      const mixStatus = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, mixProjId, "2026-06-15"),
        { pool: appPool },
      );
      expect(mixStatus.value?.expected).toBe(4000n);

      // ---- I7: Opposite-sign splits (-300/+200 on -100 net tx) succeed in BOTH orders via HTTP ----
      for (const [opp, refundFirst] of [
        [seed.oppA, false],
        [seed.oppB, true],
      ] as const) {
        const expReq = {
          partKind: "expense",
          transactionId: opp.txId,
          splitId: opp.expSplitId,
          minor: "300",
        };
        const refReq = {
          partKind: "refund",
          transactionId: opp.txId,
          splitId: opp.refSplitId,
          minor: "200",
        };
        const [first, second] = refundFirst ? [refReq, expReq] : [expReq, refReq];
        const r1 = await app.inject({
          method: "POST",
          url: `/api/v1/projects/${c2ProjId}/parts`,
          headers: mutatingHeaders(u),
          payload: first,
        });
        expect(r1.statusCode, r1.body).toBe(201);
        const r2 = await app.inject({
          method: "POST",
          url: `/api/v1/projects/${c2ProjId}/parts`,
          headers: mutatingHeaders(u),
          payload: second,
        });
        expect(r2.statusCode, r2.body).toBe(201);
      }

      // ---- I8: Restore rejects planned project_parts row with unsupported currency 'ZZZ' ----
      const plannedForRestore = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${c2ProjId}/parts`,
        headers: mutatingHeaders(u),
        payload: {
          partKind: "planned_expense",
          label: "Future flight",
          occurredOn: "2026-07-01",
          minor: "5000",
          currency: "PLN",
        },
      });
      expect(plannedForRestore.statusCode).toBe(201);

      const exportedZip = await collectZipBytes(
        exportAll(u.ctx, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
        }),
      );
      const reader = new ZipReader(new Uint8ArrayReader(exportedZip));
      const entries = await reader.getEntries();
      const writer = new ZipWriter(new Uint8ArrayWriter());
      let manifest: Record<string, unknown> | null = null;
      const files = new Map<string, Uint8Array>();
      for (const ent of entries) {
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
      await reader.close();
      const partsArr = JSON.parse(
        Buffer.from(files.get("project_parts.json")!).toString("utf8"),
      ) as Array<Record<string, unknown>>;
      const plannedRow = partsArr.find((r) => r.part_kind === "planned_expense")!;
      plannedRow.original_currency = "ZZZ";
      const nextPartsBytes = new Uint8Array(
        Buffer.from(JSON.stringify(partsArr, null, 2), "utf8"),
      );
      files.set("project_parts.json", nextPartsBytes);
      const mFiles = manifest!.files as Array<{
        path: string;
        sha256: string;
        bytes: number;
      }>;
      const pf = mFiles.find((f) => f.path === "project_parts.json")!;
      pf.sha256 = crypto.createHash("sha256").update(nextPartsBytes).digest("hex");
      pf.bytes = nextPartsBytes.byteLength;
      await writer.add(
        "manifest.json",
        new Uint8ArrayReader(
          new Uint8Array(Buffer.from(JSON.stringify(manifest, null, 2), "utf8")),
        ),
      );
      for (const [k, v] of files.entries()) {
        await writer.add(k, new Uint8ArrayReader(v));
      }
      const badPlannedZip = await writer.close();
      const dstUser = await signUpUser(app, "audit-proj-restore");
      await expect(
        planRestore(dstUser.ctx, badPlannedZip, {
          pool: appPool,
          includePrivate: true,
          includeShared: true,
        }),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "ARCHIVE_INVALID_PROJECT_PART",
      });

      // ---- I11: GET /api/v1/projects/:id/status requires read:finance (403 on read:budgets-only PAT!) ----
      const budgetsPatRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: mutatingHeaders(u),
        payload: { name: "BudgetsOnly", scopes: ["read:budgets"] },
      });
      expect(budgetsPatRes.statusCode, budgetsPatRes.body).toBe(201);
      const budgetsPat = (budgetsPatRes.json() as { token: string }).token;

      const financePatRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: mutatingHeaders(u),
        payload: { name: "FinanceRead", scopes: ["read:finance"] },
      });
      expect(financePatRes.statusCode, financePatRes.body).toBe(201);
      const financePat = (financePatRes.json() as { token: string }).token;

      const deniedStatusRes = await app.inject({
        method: "GET",
        url: `/api/v1/projects/${c2ProjId}/status`,
        headers: {
          authorization: `Bearer ${budgetsPat}`,
          "x-workspace-id": u.workspaceId,
        },
      });
      expect(deniedStatusRes.statusCode, deniedStatusRes.body).toBe(403);

      const allowedStatusRes = await app.inject({
        method: "GET",
        url: `/api/v1/projects/${c2ProjId}/status`,
        headers: {
          authorization: `Bearer ${financePat}`,
          "x-workspace-id": u.workspaceId,
        },
      });
      expect(allowedStatusRes.statusCode, allowedStatusRes.body).toBe(200);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("round-2 C2 regression: prorates claim settlements to partial project allocations BEFORE deduplicating explicit refunds across all three table cases", async () => {
    const fxProvider = createStaticFxProvider();
    const app = await buildServer({
      logger: false,
      verifyMigrations: false,
      scopePool: appPool,
      workerPool,
      authOptions: buildAuthOptions(),
      keyring,
      fxOptions: {
        country: "PL",
        nbpProvider: fxProvider,
        ecbProvider: fxProvider,
      },
      jobs: false,
    });
    await app.ready();

    try {
      const u = await signUpUser(app, "c2-partial-dedup");
      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(u),
        payload: { enabledModules: ["projects", "personal_loans"] },
      });
      expect(modRes.statusCode, modRes.body).toBe(200);

      const plnIdentity: Quote = {
        instrument: "PLN/PLN",
        currency: "PLN",
        value: { n: 1n, d: 1n },
        at: "2026-06-10T12:00:00.000Z",
        source: "identity",
        basis: "fixing",
      };

      const seeded = await withScope(
        u.ctx,
        async (tx) => {
          const accRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'C2 Bank', 'checking', 'PLN', 500000, '2026-01-01')
             RETURNING id`,
            [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
          );
          const accId = accRes.rows[0]!.id;

          const catRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Wyjazd', 'expense')
             RETURNING id`,
            [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
          );
          const catId = catRes.rows[0]!.id;

          const makePair = async (label: string) => {
            const expTx = await post(
              tx,
              accId,
              {
                sourceId: null,
                booked: "2026-06-10",
                occurred: "2026-06-10",
                amount: { minor: -30000n, currency: "PLN" },
                payee: `Hotel ${label}`,
                title: `Hotel ${label}`,
              },
              plnIdentity,
              { categoryId: catId },
            );
            const repayTx = await post(
              tx,
              accId,
              {
                sourceId: null,
                booked: "2026-06-12",
                occurred: "2026-06-12",
                amount: { minor: 20000n, currency: "PLN" },
                payee: `Zwrot ${label}`,
                title: `Zwrot ${label}`,
              },
              plnIdentity,
              { categoryId: catId },
            );
            return { expTx, repayTx };
          };

          const case1 = await makePair("Case1");
          const case2 = await makePair("Case2");
          const case3 = await makePair("Case3");
          const merchantRefundTx = await post(
            tx,
            accId,
            {
              sourceId: null,
              booked: "2026-06-13",
              occurred: "2026-06-13",
              amount: { minor: 5000n, currency: "PLN" },
              payee: "Independent Merchant Refund",
              title: "Tax rebate",
            },
            plnIdentity,
            { categoryId: catId },
          );
          return { case1, case2, case3, merchantRefundTx };
        },
        { pool: appPool },
      );

      const cases = [
        {
          name: "C2 Case A full allocation explicit refund",
          pair: seeded.case1,
          projAlloc: "30000",
          explicitRefund: "20000",
          expectedSpent: 30000n,
          expectedReceived: 20000n,
          expectedEstimate: 10000n,
        },
        {
          name: "C2 Case B partial allocation no explicit refund",
          pair: seeded.case2,
          projAlloc: "15000",
          explicitRefund: null,
          expectedSpent: 15000n,
          expectedReceived: 10000n,
          expectedEstimate: 5000n,
        },
        {
          name: "C2 Case C partial allocation explicit refund",
          pair: seeded.case3,
          projAlloc: "15000",
          explicitRefund: "10000",
          expectedSpent: 15000n,
          expectedReceived: 10000n,
          expectedEstimate: 5000n,
        },
      ] as const;

      let case2ProjId = "";
      for (const tc of cases) {
        const pRes = await app.inject({
          method: "POST",
          url: "/api/v1/projects",
          headers: mutatingHeaders(u),
          payload: {
            visibility: "private",
            name: tc.name,
            currency: "PLN",
            budgetMinor: "50000",
          },
        });
        expect(pRes.statusCode, pRes.body).toBe(201);
        const projId = (pRes.json() as { project: { id: string } }).project.id;
        if (tc.explicitRefund === null) case2ProjId = projId;

        const expPartRes = await app.inject({
          method: "POST",
          url: `/api/v1/projects/${projId}/parts`,
          headers: mutatingHeaders(u),
          payload: {
            partKind: "expense",
            transactionId: tc.pair.expTx,
            minor: tc.projAlloc,
          },
        });
        expect(expPartRes.statusCode, expPartRes.body).toBe(201);

        const claimRes = await app.inject({
          method: "POST",
          url: "/api/v1/personal-loans",
          headers: mutatingHeaders(u),
          payload: {
            kind: "expense",
            transactionId: tc.pair.expTx,
            partyAlias: "KamilC2",
            principalMinor: "20000",
            ownMinor: "10000",
          },
        });
        expect(claimRes.statusCode, claimRes.body).toBe(201);
        const claimId = (claimRes.json() as { claims: Array<{ id: string }> })
          .claims[0]!.id;

        const settleRes = await app.inject({
          method: "POST",
          url: "/api/v1/personal-loans/settlements",
          headers: mutatingHeaders(u),
          payload: {
            entries: [
              {
                day: "2026-06-12",
                kind: "bank",
                claimId,
                amountMinor: "20000",
                currency: "PLN",
                transactionId: tc.pair.repayTx,
              },
            ],
          },
        });
        expect(settleRes.statusCode, settleRes.body).toBe(201);

        if (tc.explicitRefund !== null) {
          const refPartRes = await app.inject({
            method: "POST",
            url: `/api/v1/projects/${projId}/parts`,
            headers: mutatingHeaders(u),
            payload: {
              partKind: "refund",
              transactionId: tc.pair.repayTx,
              minor: tc.explicitRefund,
            },
          });
          expect(refPartRes.statusCode, refPartRes.body).toBe(201);
        }

        const st = await withScope(
          u.ctx,
          (tx) => getProjectStatus(tx, projId, "2026-06-15"),
          { pool: appPool },
        );
        expect(st.complete, tc.name).toBe(true);
        expect(st.value?.spent, tc.name).toBe(tc.expectedSpent);
        expect(st.value?.received, tc.name).toBe(tc.expectedReceived);
        expect(st.value?.expected, tc.name).toBe(0n);
        expect(st.value?.estimate, tc.name).toBe(tc.expectedEstimate);
      }

      // Bonus: unrelated explicit merchant refund (5000) on Case 2 is NOT subtracted from linked claim repayment (10000)!
      const merchRefRes = await app.inject({
        method: "POST",
        url: `/api/v1/projects/${case2ProjId}/parts`,
        headers: mutatingHeaders(u),
        payload: {
          partKind: "refund",
          transactionId: seeded.merchantRefundTx,
          minor: "5000",
        },
      });
      expect(merchRefRes.statusCode, merchRefRes.body).toBe(201);
      const case2WithMerch = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, case2ProjId, "2026-06-15"),
        { pool: appPool },
      );
      expect(case2WithMerch.value?.received).toBe(15000n);
      expect(case2WithMerch.value?.estimate).toBe(0n);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("round-3 NEW-I2 & NEW-I3 regression: conserves whole-tx vs split-loan capacity and settlement piece remainders across whole + fallback project groups", async () => {
    const fxProvider = createStaticFxProvider();
    const app = await buildServer({
      logger: false,
      verifyMigrations: false,
      scopePool: appPool,
      workerPool,
      authOptions: buildAuthOptions(),
      keyring,
      fxOptions: {
        country: "PL",
        nbpProvider: fxProvider,
        ecbProvider: fxProvider,
      },
      jobs: false,
      rateLimit: false,
    });
    await app.ready();

    try {
      const u = await signUpUser(app, "new-i2-i3-conserve");
      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: mutatingHeaders(u),
        payload: { enabledModules: ["projects", "personal_loans"] },
      });
      expect(modRes.statusCode, modRes.body).toBe(200);

      const plnIdentity: Quote = {
        instrument: "PLN/PLN",
        currency: "PLN",
        value: { n: 1n, d: 1n },
        at: "2026-07-01T12:00:00.000Z",
        source: "identity",
        basis: "fixing",
      };

      const seeded = await withScope(
        u.ctx,
        async (tx) => {
          const accRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Conserve Bank', 'checking', 'PLN', 1000000, '2026-01-01')
             RETURNING id`,
            [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
          );
          const accId = accRes.rows[0]!.id;

          const catRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'ConserveCat', 'expense')
             RETURNING id`,
            [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
          );
          const catId = catRes.rows[0]!.id;

          const makeSplit30k = async (label: string) => {
            const expTx = await post(
              tx,
              accId,
              {
                sourceId: null,
                booked: "2026-07-01",
                occurred: "2026-07-01",
                amount: { minor: -30000n, currency: "PLN" },
                payee: `Exp ${label}`,
                title: `Exp ${label}`,
              },
              plnIdentity,
            );
            await split(tx, expTx, [
              { category: catId, minor: -15000n, note: "Split A" },
              { category: catId, minor: -15000n, note: "Split B" },
            ]);
            const splits = (
              await tx.client.query<{ id: string }>(
                "SELECT id FROM public.splits WHERE transaction_id = $1::uuid ORDER BY position ASC",
                [expTx],
              )
            ).rows;
            return {
              expTx,
              splitA: splits[0]!.id,
              splitB: splits[1]!.id,
            };
          };

          const makeRepay = async (minor: bigint, label: string) =>
            post(
              tx,
              accId,
              {
                sourceId: null,
                booked: "2026-07-05",
                occurred: "2026-07-05",
                amount: { minor, currency: "PLN" },
                payee: `Repay ${label}`,
                title: `Repay ${label}`,
              },
              plnIdentity,
              { categoryId: catId },
            );

          // NEW-I2 fixture: 30000 split 15000/15000, whole claim 10000 + splitA claim 10000
          const i2 = await makeSplit30k("NEW-I2");
          const i2RepayWhole = await makeRepay(10000n, "I2-Whole");
          const i2RepaySplitA = await makeRepay(10000n, "I2-SplitA");

          // NEW-I3a fixture: 30000 split 15000/15000, whole claim 10000 settled 5001 + 4999
          const i3a = await makeSplit30k("NEW-I3a");
          const i3aRepay1 = await makeRepay(5001n, "I3a-5001");
          const i3aRepay2 = await makeRepay(4999n, "I3a-4999");

          // NEW-I3b stress fixture: 30000 split 15000/15000, whole claim 10100 settled 100 x 101
          const i3b = await makeSplit30k("NEW-I3b");
          const i3bRepays: string[] = [];
          for (let k = 0; k < 100; k += 1) {
            i3bRepays.push(await makeRepay(101n, `I3b-${k}`));
          }

          return {
            i2,
            i2RepayWhole,
            i2RepaySplitA,
            i3a,
            i3aRepay1,
            i3aRepay2,
            i3b,
            i3bRepays,
          };
        },
        { pool: appPool },
      );

      // ---- Case 1: NEW-I2 mixed whole + split claims ----
      const pI2 = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/projects",
            headers: mutatingHeaders(u),
            payload: {
              visibility: "private",
              name: "NEW-I2 Mixed Claims",
              currency: "PLN",
              budgetMinor: "50000",
            },
          })
        ).json() as { project: { id: string } }
      ).project.id;

      // Project parts: 15000 whole + 15000 on split B
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/projects/${pI2}/parts`,
            headers: mutatingHeaders(u),
            payload: {
              partKind: "expense",
              transactionId: seeded.i2.expTx,
              minor: "15000",
            },
          })
        ).statusCode,
      ).toBe(201);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/projects/${pI2}/parts`,
            headers: mutatingHeaders(u),
            payload: {
              partKind: "expense",
              transactionId: seeded.i2.expTx,
              splitId: seeded.i2.splitB,
              minor: "15000",
            },
          })
        ).statusCode,
      ).toBe(201);

      // Claims: 10000 whole-tx + 10000 on split A (sum principal + own = 30000 <= 30000)
      const i2WholeClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(u),
        payload: {
          kind: "expense",
          transactionId: seeded.i2.expTx,
          partyAlias: "OlaI2Whole",
          principalMinor: "10000",
          ownMinor: "5000",
        },
      });
      expect(i2WholeClaimRes.statusCode, i2WholeClaimRes.body).toBe(201);
      const i2WholeClaimId = (
        i2WholeClaimRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;
      const i2SplitAClaimRes = await app.inject({
        method: "POST",
        url: "/api/v1/personal-loans",
        headers: mutatingHeaders(u),
        payload: {
          kind: "expense",
          transactionId: seeded.i2.expTx,
          splitId: seeded.i2.splitA,
          partyAlias: "OlaI2SplitA",
          principalMinor: "10000",
          ownMinor: "5000",
        },
      });
      expect(i2SplitAClaimRes.statusCode, i2SplitAClaimRes.body).toBe(201);
      const i2SplitAClaimId = (
        i2SplitAClaimRes.json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      // Settle both claims in full
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: i2WholeClaimId,
                  amountMinor: "10000",
                  currency: "PLN",
                  transactionId: seeded.i2RepayWhole,
                },
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: i2SplitAClaimId,
                  amountMinor: "10000",
                  currency: "PLN",
                  transactionId: seeded.i2RepaySplitA,
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);

      // Explicit 10000 refund on split A's repayment
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/projects/${pI2}/parts`,
            headers: mutatingHeaders(u),
            payload: {
              partKind: "refund",
              transactionId: seeded.i2RepaySplitA,
              minor: "10000",
            },
          })
        ).statusCode,
      ).toBe(201);

      const stI2 = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pI2, "2026-07-10"),
        { pool: appPool },
      );
      expect(stI2.complete).toBe(true);
      expect(stI2.value?.spent).toBe(30000n);
      expect(stI2.value?.received).toBe(20000n);
      expect(stI2.value?.expected).toBe(0n);
      expect(stI2.value?.estimate).toBe(10000n);

      // ---- Case 2: NEW-I3a (5001 + 4999 explicit refunds across equal whole + split parts) ----
      const pI3a = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/projects",
            headers: mutatingHeaders(u),
            payload: {
              visibility: "private",
              name: "NEW-I3a Rounding Pair",
              currency: "PLN",
              budgetMinor: "50000",
            },
          })
        ).json() as { project: { id: string } }
      ).project.id;

      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/projects/${pI3a}/parts`,
            headers: mutatingHeaders(u),
            payload: {
              partKind: "expense",
              transactionId: seeded.i3a.expTx,
              minor: "15000",
            },
          })
        ).statusCode,
      ).toBe(201);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/projects/${pI3a}/parts`,
            headers: mutatingHeaders(u),
            payload: {
              partKind: "expense",
              transactionId: seeded.i3a.expTx,
              splitId: seeded.i3a.splitA,
              minor: "15000",
            },
          })
        ).statusCode,
      ).toBe(201);

      const i3aClaimId = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans",
            headers: mutatingHeaders(u),
            payload: {
              kind: "expense",
              transactionId: seeded.i3a.expTx,
              partyAlias: "OlaI3a",
              principalMinor: "10000",
              ownMinor: "20000",
            },
          })
        ).json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: i3aClaimId,
                  amountMinor: "5001",
                  currency: "PLN",
                  transactionId: seeded.i3aRepay1,
                },
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: i3aClaimId,
                  amountMinor: "4999",
                  currency: "PLN",
                  transactionId: seeded.i3aRepay2,
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);

      for (const [txId, minor] of [
        [seeded.i3aRepay1, "5001"],
        [seeded.i3aRepay2, "4999"],
      ] as const) {
        expect(
          (
            await app.inject({
              method: "POST",
              url: `/api/v1/projects/${pI3a}/parts`,
              headers: mutatingHeaders(u),
              payload: {
                partKind: "refund",
                transactionId: txId,
                minor,
              },
            })
          ).statusCode,
        ).toBe(201);
      }

      const stI3a = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pI3a, "2026-07-10"),
        { pool: appPool },
      );
      expect(stI3a.complete).toBe(true);
      expect(stI3a.value?.spent).toBe(30000n);
      expect(stI3a.value?.received).toBe(10000n);
      expect(stI3a.value?.expected).toBe(0n);
      expect(stI3a.value?.estimate).toBe(20000n);

      // ---- Case 3: NEW-I3b stress (100 x 101 explicit refunds -> exact 10100, zero rounding drift) ----
      const pI3b = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/projects",
            headers: mutatingHeaders(u),
            payload: {
              visibility: "private",
              name: "NEW-I3b 100x101",
              currency: "PLN",
              budgetMinor: "50000",
            },
          })
        ).json() as { project: { id: string } }
      ).project.id;

      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/projects/${pI3b}/parts`,
            headers: mutatingHeaders(u),
            payload: {
              partKind: "expense",
              transactionId: seeded.i3b.expTx,
              minor: "15000",
            },
          })
        ).statusCode,
      ).toBe(201);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/projects/${pI3b}/parts`,
            headers: mutatingHeaders(u),
            payload: {
              partKind: "expense",
              transactionId: seeded.i3b.expTx,
              splitId: seeded.i3b.splitA,
              minor: "15000",
            },
          })
        ).statusCode,
      ).toBe(201);

      const i3bClaimId = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans",
            headers: mutatingHeaders(u),
            payload: {
              kind: "expense",
              transactionId: seeded.i3b.expTx,
              partyAlias: "OlaI3b",
              principalMinor: "10100",
              ownMinor: "19900",
            },
          })
        ).json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      // Batch settle in chunks of 25
      for (let offset = 0; offset < seeded.i3bRepays.length; offset += 25) {
        const chunk = seeded.i3bRepays.slice(offset, offset + 25);
        expect(
          (
            await app.inject({
              method: "POST",
              url: "/api/v1/personal-loans/settlements",
              headers: mutatingHeaders(u),
              payload: {
                entries: chunk.map((repayTxId) => ({
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: i3bClaimId,
                  amountMinor: "101",
                  currency: "PLN",
                  transactionId: repayTxId,
                })),
              },
            })
          ).statusCode,
        ).toBe(201);
      }

      for (const repayTxId of seeded.i3bRepays) {
        expect(
          (
            await app.inject({
              method: "POST",
              url: `/api/v1/projects/${pI3b}/parts`,
              headers: mutatingHeaders(u),
              payload: {
                partKind: "refund",
                transactionId: repayTxId,
                minor: "101",
              },
            })
          ).statusCode,
        ).toBe(201);
      }

      const stI3b = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pI3b, "2026-07-10"),
        { pool: appPool },
      );
      expect(stI3b.complete).toBe(true);
      expect(stI3b.value?.spent).toBe(30000n);
      expect(stI3b.value?.received).toBe(10100n);
      expect(stI3b.value?.expected).toBe(0n);
      expect(stI3b.value?.estimate).toBe(19900n);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("conserves mixed whole+split claims across all states (C1), eliminates cross-currency explicit refund double-counting (C2), and avoids open+repaid rounding drift (Minor #1)", async () => {
    const fxProvider = createStaticFxProvider();
    const app = await buildServer({
      logger: false,
      verifyMigrations: false,
      scopePool: appPool,
      workerPool,
      authOptions: buildAuthOptions(),
      keyring,
      fxOptions: {
        country: "PL",
        nbpProvider: fxProvider,
        ecbProvider: fxProvider,
      },
      jobs: false,
      rateLimit: false,
    });
    await app.ready();

    try {
      const u = await signUpUser(app, "wave-b-c1-c2-m1");
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/api/v1/modules",
            headers: mutatingHeaders(u),
            payload: { enabledModules: ["projects", "personal_loans"] },
          })
        ).statusCode,
      ).toBe(200);

      const plnIdentity: Quote = {
        instrument: "PLN/PLN",
        currency: "PLN",
        value: { n: 1n, d: 1n },
        at: "2026-07-01T12:00:00.000Z",
        source: "identity",
        basis: "fixing",
      };
      const eurToPln4: Quote = {
        instrument: "EUR/PLN",
        currency: "PLN",
        value: { n: 4n, d: 1n },
        at: "2026-07-05T12:00:00.000Z",
        source: "nbp:table_a",
        basis: "fixing",
      };

      const seeded = await withScope(
        u.ctx,
        async (tx) => {
          const plnAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'C1C2 PLN', 'checking', 'PLN', 5000000, '2026-01-01')
               RETURNING id`,
              [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
            )
          ).rows[0]!.id;

          const eurAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'C1C2 EUR', 'checking', 'EUR', 500000, '2026-01-01')
               RETURNING id`,
              [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
            )
          ).rows[0]!.id;

          const catId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.categories (
                 workspace_id, scope_id, owner_user_id, visibility, name, kind
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'C1C2 Cat', 'expense')
               RETURNING id`,
              [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
            )
          ).rows[0]!.id;

          const mkSplitTx = async (
            tag: string,
            splitAmounts: readonly bigint[],
          ): Promise<{ expTx: string; splits: string[] }> => {
            const total = splitAmounts.reduce((a, b) => a + b, 0n);
            const expTx = await post(
              tx,
              plnAcc,
              {
                sourceId: null,
                booked: "2026-07-01",
                occurred: "2026-07-01",
                amount: { minor: -total, currency: "PLN" },
                payee: `Vendor ${tag}`,
                title: `Split ${tag}`,
              },
              plnIdentity,
            );
            await split(
              tx,
              expTx,
              splitAmounts.map((amt, i) => ({
                category: catId,
                minor: -amt,
                note: `${tag}-${i}`,
              })),
            );
            const splits = (
              await tx.client.query<{ id: string }>(
                "SELECT id FROM public.splits WHERE transaction_id = $1::uuid ORDER BY position ASC",
                [expTx],
              )
            ).rows.map((r) => r.id);
            return { expTx, splits };
          };

          const mkPlnInflow = async (tag: string, minor: bigint) =>
            post(
              tx,
              plnAcc,
              {
                sourceId: null,
                booked: "2026-07-05",
                occurred: "2026-07-05",
                amount: { minor, currency: "PLN" },
                payee: `Repayer ${tag}`,
                title: `Repay ${tag}`,
              },
              plnIdentity,
            );

          const mkEurInflow = async (tag: string, minor: bigint) =>
            post(
              tx,
              eurAcc,
              {
                sourceId: null,
                booked: "2026-07-05",
                occurred: "2026-07-05",
                amount: { minor, currency: "EUR" },
                payee: `EurRepayer ${tag}`,
                title: `EurRepay ${tag}`,
              },
              eurToPln4,
            );

          // C1 2-way fixture
          const c1TwoWay = await mkSplitTx("c1-2way", [15000n, 15000n]);
          const c1HalfRepayW = await mkPlnInflow("c1-half-w", 5000n);
          const c1HalfRepayA = await mkPlnInflow("c1-half-a", 5000n);
          const c1RestRepayW = await mkPlnInflow("c1-rest-w", 5000n);
          const c1RestRepayA = await mkPlnInflow("c1-rest-a", 5000n);

          // C1 3-way fixture (10000/10000/10000)
          const c1ThreeWay = await mkSplitTx("c1-3way", [
            10000n,
            10000n,
            10000n,
          ]);
          const c1ThreeRepayS = await mkPlnInflow("c1-3w-s", 10000n);
          const c1ThreeRepayW = await mkPlnInflow("c1-3w-w", 10000n);

          // C2a: single 1 EUR -> 4 PLN
          const c2Single = await mkSplitTx("c2-1eur", [15000n, 15000n]);
          const c2SingleEur = await mkEurInflow("c2-1eur-r", 1n);

          // C2b: 100 x (1 EUR -> 4 PLN)
          const c2Hundred = await mkSplitTx("c2-100x", [15000n, 15000n]);
          const c2HundredEurs: string[] = [];
          for (let i = 0; i < 100; i += 1) {
            c2HundredEurs.push(await mkEurInflow(`c2-100-${i}`, 1n));
          }

          // C2c: 1 EUR + 2499 EUR @ 4 PLN (= 10000 PLN)
          const c2MixedEur = await mkSplitTx("c2-1+2499", [15000n, 15000n]);
          const c2MixedEur1 = await mkEurInflow("c2-mix-1", 1n);
          const c2MixedEur2499 = await mkEurInflow("c2-mix-2499", 2499n);

          // Minor #1: 50% allocated project (15000 of 30000) with 10000 claim (5001 repaid + 4999 open)
          const m1Tx = await post(
            tx,
            plnAcc,
            {
              sourceId: null,
              booked: "2026-07-01",
              occurred: "2026-07-01",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "Minor1 Vendor",
              title: "Minor1 Half Alloc",
            },
            plnIdentity,
          );
          const m1Repay5001 = await mkPlnInflow("m1-5001", 5001n);

          return {
            c1TwoWay,
            c1HalfRepayW,
            c1HalfRepayA,
            c1RestRepayW,
            c1RestRepayA,
            c1ThreeWay,
            c1ThreeRepayS,
            c1ThreeRepayW,
            c2Single,
            c2SingleEur,
            c2Hundred,
            c2HundredEurs,
            c2MixedEur,
            c2MixedEur1,
            c2MixedEur2499,
            m1Tx,
            m1Repay5001,
          };
        },
        { pool: appPool },
      );

      const createProj = async (name: string): Promise<string> =>
        (
          (
            await app.inject({
              method: "POST",
              url: "/api/v1/projects",
              headers: mutatingHeaders(u),
              payload: {
                visibility: "private",
                name,
                currency: "PLN",
                budgetMinor: "50000",
              },
            })
          ).json() as { project: { id: string } }
        ).project.id;

      const addPart = async (
        projId: string,
        payload: Record<string, unknown>,
      ): Promise<void> => {
        const res = await app.inject({
          method: "POST",
          url: `/api/v1/projects/${projId}/parts`,
          headers: mutatingHeaders(u),
          payload,
        });
        expect(res.statusCode, res.body).toBe(201);
      };

      // ---- C1 (2-way): 30000 tx split 15000/15000, project 15000 whole + 15000 split B,
      //                  claims 10000 whole + 10000 split A across all 4 lifecycle states ----
      const pC1 = await createProj("C1 2-Way Conservation");
      await addPart(pC1, {
        partKind: "expense",
        transactionId: seeded.c1TwoWay.expTx,
        minor: "15000",
      });
      await addPart(pC1, {
        partKind: "expense",
        transactionId: seeded.c1TwoWay.expTx,
        splitId: seeded.c1TwoWay.splits[1],
        minor: "15000",
      });

      const c1WholeClaimId = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans",
            headers: mutatingHeaders(u),
            payload: {
              kind: "expense",
              transactionId: seeded.c1TwoWay.expTx,
              partyAlias: "C1Whole",
              principalMinor: "10000",
              ownMinor: "5000",
            },
          })
        ).json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;
      const c1SplitAClaimId = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans",
            headers: mutatingHeaders(u),
            payload: {
              kind: "expense",
              transactionId: seeded.c1TwoWay.expTx,
              splitId: seeded.c1TwoWay.splits[0],
              partyAlias: "C1SplitA",
              principalMinor: "10000",
              ownMinor: "5000",
            },
          })
        ).json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      // State 1: Both open -> received=0, expected=20000
      const stC1Open = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pC1, "2026-07-10"),
        { pool: appPool },
      );
      expect(stC1Open.value?.received).toBe(0n);
      expect(stC1Open.value?.expected).toBe(20000n);
      expect(stC1Open.value?.estimate).toBe(10000n);

      // State 2: Both half settled (5000 each) -> received=10000, expected=10000
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c1WholeClaimId,
                  amountMinor: "5000",
                  currency: "PLN",
                  transactionId: seeded.c1HalfRepayW,
                },
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c1SplitAClaimId,
                  amountMinor: "5000",
                  currency: "PLN",
                  transactionId: seeded.c1HalfRepayA,
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);
      const stC1Half = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pC1, "2026-07-10"),
        { pool: appPool },
      );
      expect(stC1Half.value?.received).toBe(10000n);
      expect(stC1Half.value?.expected).toBe(10000n);
      expect(stC1Half.value?.estimate).toBe(10000n);

      // State 3: Both fully settled (no explicit refund) -> received=20000, expected=0
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c1WholeClaimId,
                  amountMinor: "5000",
                  currency: "PLN",
                  transactionId: seeded.c1RestRepayW,
                },
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c1SplitAClaimId,
                  amountMinor: "5000",
                  currency: "PLN",
                  transactionId: seeded.c1RestRepayA,
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);
      const stC1SettledNoRef = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pC1, "2026-07-10"),
        { pool: appPool },
      );
      expect(stC1SettledNoRef.value?.received).toBe(20000n);
      expect(stC1SettledNoRef.value?.expected).toBe(0n);

      // State 4: Both fully settled + explicit refund 5000 -> STILL received=20000, expected=0
      await addPart(pC1, {
        partKind: "refund",
        transactionId: seeded.c1HalfRepayA,
        minor: "5000",
      });
      const stC1SettledWithRef = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pC1, "2026-07-10"),
        { pool: appPool },
      );
      expect(stC1SettledWithRef.value?.received).toBe(20000n);
      expect(stC1SettledWithRef.value?.expected).toBe(0n);

      // ---- C1 (3-way): 30000 tx, project 10000 whole + 10000 matched split + 10000 fallback split,
      //                  10000 split claim + 10000 whole claim (fully repaid) -> received=20000 ----
      const pC1Three = await createProj("C1 3-Way Conservation");
      await addPart(pC1Three, {
        partKind: "expense",
        transactionId: seeded.c1ThreeWay.expTx,
        minor: "10000",
      });
      await addPart(pC1Three, {
        partKind: "expense",
        transactionId: seeded.c1ThreeWay.expTx,
        splitId: seeded.c1ThreeWay.splits[0],
        minor: "10000",
      });
      await addPart(pC1Three, {
        partKind: "expense",
        transactionId: seeded.c1ThreeWay.expTx,
        splitId: seeded.c1ThreeWay.splits[1],
        minor: "10000",
      });

      const c1ThreeSplitClaimId = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans",
            headers: mutatingHeaders(u),
            payload: {
              kind: "expense",
              transactionId: seeded.c1ThreeWay.expTx,
              splitId: seeded.c1ThreeWay.splits[0],
              partyAlias: "C1ThreeSplit",
              principalMinor: "10000",
              ownMinor: "0",
            },
          })
        ).json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;
      const c1ThreeWholeClaimId = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans",
            headers: mutatingHeaders(u),
            payload: {
              kind: "expense",
              transactionId: seeded.c1ThreeWay.expTx,
              partyAlias: "C1ThreeWhole",
              principalMinor: "10000",
              ownMinor: "10000",
            },
          })
        ).json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;

      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c1ThreeSplitClaimId,
                  amountMinor: "10000",
                  currency: "PLN",
                  transactionId: seeded.c1ThreeRepayS,
                },
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c1ThreeWholeClaimId,
                  amountMinor: "10000",
                  currency: "PLN",
                  transactionId: seeded.c1ThreeRepayW,
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);

      const stC1Three = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pC1Three, "2026-07-10"),
        { pool: appPool },
      );
      expect(stC1Three.value?.received).toBe(20000n);
      expect(stC1Three.value?.expected).toBe(0n);

      // ---- C2: Cross-currency 1 EUR -> 4 PLN explicit refund dedup across equal whole + fallback parts ----
      // C2a: single 1 EUR @ 4 PLN -> received=4 (NOT 6)
      const pC2a = await createProj("C2a Single 1 EUR");
      await addPart(pC2a, {
        partKind: "expense",
        transactionId: seeded.c2Single.expTx,
        minor: "15000",
      });
      await addPart(pC2a, {
        partKind: "expense",
        transactionId: seeded.c2Single.expTx,
        splitId: seeded.c2Single.splits[0],
        minor: "15000",
      });
      const c2aClaimId = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans",
            headers: mutatingHeaders(u),
            payload: {
              kind: "expense",
              transactionId: seeded.c2Single.expTx,
              partyAlias: "C2aFriend",
              principalMinor: "4",
              ownMinor: "29996",
            },
          })
        ).json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c2aClaimId,
                  amountMinor: "1",
                  currency: "EUR",
                  transactionId: seeded.c2SingleEur,
                  fx: {
                    instrument: "EUR/PLN",
                    currency: "PLN",
                    n: "4",
                    d: "1",
                    at: "2026-07-05T12:00:00.000Z",
                    source: "nbp:table_a",
                    basis: "fixing",
                  },
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);
      await addPart(pC2a, {
        partKind: "refund",
        transactionId: seeded.c2SingleEur,
        minor: "1",
      });
      const stC2a = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pC2a, "2026-07-10"),
        { pool: appPool },
      );
      expect(stC2a.value?.received).toBe(4n);
      expect(stC2a.value?.expected).toBe(0n);

      // C2b: 100 x (1 EUR @ 4 PLN) -> received=400 (NOT 600)
      const pC2b = await createProj("C2b 100x 1 EUR");
      await addPart(pC2b, {
        partKind: "expense",
        transactionId: seeded.c2Hundred.expTx,
        minor: "15000",
      });
      await addPart(pC2b, {
        partKind: "expense",
        transactionId: seeded.c2Hundred.expTx,
        splitId: seeded.c2Hundred.splits[0],
        minor: "15000",
      });
      const c2bClaimId = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans",
            headers: mutatingHeaders(u),
            payload: {
              kind: "expense",
              transactionId: seeded.c2Hundred.expTx,
              partyAlias: "C2bFriend",
              principalMinor: "400",
              ownMinor: "29600",
            },
          })
        ).json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;
      for (let off = 0; off < seeded.c2HundredEurs.length; off += 25) {
        const chunk = seeded.c2HundredEurs.slice(off, off + 25);
        expect(
          (
            await app.inject({
              method: "POST",
              url: "/api/v1/personal-loans/settlements",
              headers: mutatingHeaders(u),
              payload: {
                entries: chunk.map((txId) => ({
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c2bClaimId,
                  amountMinor: "1",
                  currency: "EUR",
                  transactionId: txId,
                  fx: {
                    instrument: "EUR/PLN",
                    currency: "PLN",
                    n: "4",
                    d: "1",
                    at: "2026-07-05T12:00:00.000Z",
                    source: "nbp:table_a",
                    basis: "fixing",
                  },
                })),
              },
            })
          ).statusCode,
        ).toBe(201);
      }
      for (const txId of seeded.c2HundredEurs) {
        await addPart(pC2b, {
          partKind: "refund",
          transactionId: txId,
          minor: "1",
        });
      }
      const stC2b = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pC2b, "2026-07-10"),
        { pool: appPool },
      );
      expect(stC2b.value?.received).toBe(400n);
      expect(stC2b.value?.expected).toBe(0n);

      // C2c: 1 + 2499 EUR @ 4 PLN (= 10000 PLN) -> received=10000 (NOT 10002)
      const pC2c = await createProj("C2c 1+2499 EUR");
      await addPart(pC2c, {
        partKind: "expense",
        transactionId: seeded.c2MixedEur.expTx,
        minor: "15000",
      });
      await addPart(pC2c, {
        partKind: "expense",
        transactionId: seeded.c2MixedEur.expTx,
        splitId: seeded.c2MixedEur.splits[0],
        minor: "15000",
      });
      const c2cClaimId = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans",
            headers: mutatingHeaders(u),
            payload: {
              kind: "expense",
              transactionId: seeded.c2MixedEur.expTx,
              partyAlias: "C2cFriend",
              principalMinor: "10000",
              ownMinor: "20000",
            },
          })
        ).json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c2cClaimId,
                  amountMinor: "1",
                  currency: "EUR",
                  transactionId: seeded.c2MixedEur1,
                  fx: {
                    instrument: "EUR/PLN",
                    currency: "PLN",
                    n: "4",
                    d: "1",
                    at: "2026-07-05T12:00:00.000Z",
                    source: "nbp:table_a",
                    basis: "fixing",
                  },
                },
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c2cClaimId,
                  amountMinor: "2499",
                  currency: "EUR",
                  transactionId: seeded.c2MixedEur2499,
                  fx: {
                    instrument: "EUR/PLN",
                    currency: "PLN",
                    n: "4",
                    d: "1",
                    at: "2026-07-05T12:00:00.000Z",
                    source: "nbp:table_a",
                    basis: "fixing",
                  },
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);
      await addPart(pC2c, {
        partKind: "refund",
        transactionId: seeded.c2MixedEur1,
        minor: "1",
      });
      await addPart(pC2c, {
        partKind: "refund",
        transactionId: seeded.c2MixedEur2499,
        minor: "2499",
      });
      const stC2c = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pC2c, "2026-07-10"),
        { pool: appPool },
      );
      expect(stC2c.value?.received).toBe(10000n);
      expect(stC2c.value?.expected).toBe(0n);

      // ---- Minor #1: Half-allocated 15000 of 30000 with 10000 claim (5001 repaid + 4999 open)
      //                MUST conserve received + expected === 5000 (NOT 5001) ----
      const pM1 = await createProj("Minor #1 Open+Repaid Conservation");
      await addPart(pM1, {
        partKind: "expense",
        transactionId: seeded.m1Tx,
        minor: "15000",
      });
      const m1ClaimId = (
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans",
            headers: mutatingHeaders(u),
            payload: {
              kind: "expense",
              transactionId: seeded.m1Tx,
              partyAlias: "M1Friend",
              principalMinor: "10000",
              ownMinor: "20000",
            },
          })
        ).json() as { claims: Array<{ id: string }> }
      ).claims[0]!.id;
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: m1ClaimId,
                  amountMinor: "5001",
                  currency: "PLN",
                  transactionId: seeded.m1Repay5001,
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);
      const stM1 = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pM1, "2026-07-10"),
        { pool: appPool },
      );
      expect(stM1.complete).toBe(true);
      expect(stM1.value!.received + stM1.value!.expected).toBe(5000n);
    } finally {
      await app.close();
    }
  }, 90_000);

  it("final-recheck C2 shared-FX global dedup & C1/Minor-#1 bucket remaining-capacity conservation", async () => {
    const fxProvider = createStaticFxProvider();
    const app = await buildServer({
      logger: false,
      verifyMigrations: false,
      scopePool: appPool,
      workerPool,
      authOptions: buildAuthOptions(),
      keyring,
      fxOptions: {
        country: "PL",
        nbpProvider: fxProvider,
        ecbProvider: fxProvider,
      },
      jobs: false,
      rateLimit: false,
    });
    await app.ready();

    try {
      const u = await signUpUser(app, "recheck2-c1-c2");
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/api/v1/modules",
            headers: mutatingHeaders(u),
            payload: { enabledModules: ["projects", "personal_loans"] },
          })
        ).statusCode,
      ).toBe(200);

      const plnIdentity: Quote = {
        instrument: "PLN/PLN",
        currency: "PLN",
        value: { n: 1n, d: 1n },
        at: "2026-07-01T12:00:00.000Z",
        source: "identity",
        basis: "fixing",
      };
      const eurToPln4: Quote = {
        instrument: "EUR/PLN",
        currency: "PLN",
        value: { n: 4n, d: 1n },
        at: "2026-07-05T12:00:00.000Z",
        source: "nbp:table_a",
        basis: "fixing",
      };
      const fxDto = {
        instrument: "EUR/PLN",
        currency: "PLN",
        n: "4",
        d: "1",
        at: "2026-07-05T12:00:00.000Z",
        source: "nbp:table_a",
        basis: "fixing" as const,
      };

      const seeded = await withScope(
        u.ctx,
        async (tx) => {
          const plnAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'RC2 PLN', 'checking', 'PLN', 5000000, '2026-01-01')
               RETURNING id`,
              [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
            )
          ).rows[0]!.id;
          const eurAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'RC2 EUR', 'checking', 'EUR', 500000, '2026-01-01')
               RETURNING id`,
              [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
            )
          ).rows[0]!.id;
          const catId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.categories (
                 workspace_id, scope_id, owner_user_id, visibility, name, kind
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'RC2 Cat', 'expense')
               RETURNING id`,
              [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
            )
          ).rows[0]!.id;

          const mkSplit30k = async (tag: string) => {
            const expTx = await post(
              tx,
              plnAcc,
              {
                sourceId: null,
                booked: "2026-07-01",
                occurred: "2026-07-01",
                amount: { minor: -30000n, currency: "PLN" },
                payee: `Vendor ${tag}`,
                title: `Split ${tag}`,
              },
              plnIdentity,
            );
            await split(tx, expTx, [
              { category: catId, minor: -15000n, note: `${tag}-A` },
              { category: catId, minor: -15000n, note: `${tag}-B` },
            ]);
            const splits = (
              await tx.client.query<{ id: string }>(
                "SELECT id FROM public.splits WHERE transaction_id = $1::uuid ORDER BY position ASC",
                [expTx],
              )
            ).rows.map((r) => r.id);
            return { expTx, splitA: splits[0]!, splitB: splits[1]! };
          };

          const mkPlnInflow = async (tag: string, minor: bigint) =>
            post(
              tx,
              plnAcc,
              {
                sourceId: null,
                booked: "2026-07-05",
                occurred: "2026-07-05",
                amount: { minor, currency: "PLN" },
                payee: `Repay ${tag}`,
                title: `Repay ${tag}`,
              },
              plnIdentity,
              { categoryId: catId },
            );

          const mkEurInflow = async (tag: string, minor: bigint) =>
            post(
              tx,
              eurAcc,
              {
                sourceId: null,
                booked: "2026-07-05",
                occurred: "2026-07-05",
                amount: { minor, currency: "EUR" },
                payee: `EurRepay ${tag}`,
                title: `EurRepay ${tag}`,
              },
              eurToPln4,
              { categoryId: catId },
            );

          // C2 shared FX fixtures
          const c2TwoClaimsExp = await mkSplit30k("C2Shared1");
          const c2TwoClaimsEur = await mkEurInflow("C2Shared1-2EUR", 2n);

          const c2FiftyExp = await mkSplit30k("C2Shared50");
          const c2FiftyEur = await mkEurInflow("C2Shared50-100EUR", 100n);

          const c2OneClaimTwoPiecesExp = await mkSplit30k("C2OneClaim2P");
          const c2OneClaimTwoPiecesEur = await mkEurInflow("C2OneClaim2P-2EUR", 2n);

          // C1 / Minor #1 conservation fixtures
          const c1Fix1 = await mkSplit30k("C1Fix1");
          const c1Fix1Repay5002 = await mkPlnInflow("C1Fix1-5002", 5002n);

          const c1Fix2 = await mkSplit30k("C1Fix2");
          const c1Fix2Repay1 = await mkPlnInflow("C1Fix2-1", 1n);

          const c1Fix3 = await mkSplit30k("C1Fix3");
          const c1Fix3Repay10002 = await mkPlnInflow("C1Fix3-10002", 10002n);

          return {
            c2TwoClaimsExp,
            c2TwoClaimsEur,
            c2FiftyExp,
            c2FiftyEur,
            c2OneClaimTwoPiecesExp,
            c2OneClaimTwoPiecesEur,
            c1Fix1,
            c1Fix1Repay5002,
            c1Fix2,
            c1Fix2Repay1,
            c1Fix3,
            c1Fix3Repay10002,
          };
        },
        { pool: appPool },
      );

      const createProj = async (name: string) => {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/projects",
          headers: mutatingHeaders(u),
          payload: {
            visibility: "private",
            name,
            currency: "PLN",
            budgetMinor: "100000",
          },
        });
        expect(res.statusCode, res.body).toBe(201);
        return (res.json() as { project: { id: string } }).project.id;
      };
      const addPart = async (
        projId: string,
        payload: Record<string, unknown>,
      ) => {
        const res = await app.inject({
          method: "POST",
          url: `/api/v1/projects/${projId}/parts`,
          headers: mutatingHeaders(u),
          payload,
        });
        expect(res.statusCode, res.body).toBe(201);
      };
      const createClaim = async (payload: Record<string, unknown>) => {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/personal-loans",
          headers: mutatingHeaders(u),
          payload,
        });
        expect(res.statusCode, res.body).toBe(201);
        return (res.json() as { claims: Array<{ id: string }> }).claims[0]!.id;
      };

      // ---- C2-1: 50%-allocated project, two claims each settled 1 EUR -> 4 PLN sharing 1 repayTx, explicit refund 1 EUR -> received=4 (NOT 6) ----
      const pC2s1 = await createProj("RC2 C2 TwoClaims 1EUR");
      await addPart(pC2s1, {
        partKind: "expense",
        transactionId: seeded.c2TwoClaimsExp.expTx,
        minor: "15000",
      });
      const c2s1ClaimA = await createClaim({
        kind: "expense",
        transactionId: seeded.c2TwoClaimsExp.expTx,
        partyAlias: "RC2FriendA",
        principalMinor: "4",
        ownMinor: "0",
      });
      const c2s1ClaimB = await createClaim({
        kind: "expense",
        transactionId: seeded.c2TwoClaimsExp.expTx,
        partyAlias: "RC2FriendB",
        principalMinor: "4",
        ownMinor: "0",
      });
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c2s1ClaimA,
                  amountMinor: "1",
                  currency: "EUR",
                  transactionId: seeded.c2TwoClaimsEur,
                  fx: fxDto,
                },
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c2s1ClaimB,
                  amountMinor: "1",
                  currency: "EUR",
                  transactionId: seeded.c2TwoClaimsEur,
                  fx: fxDto,
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);
      await addPart(pC2s1, {
        partKind: "refund",
        transactionId: seeded.c2TwoClaimsEur,
        minor: "1",
      });
      const stC2s1 = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pC2s1, "2026-07-10"),
        { pool: appPool },
      );
      expect(stC2s1.value?.received).toBe(4n);
      expect(stC2s1.value?.expected).toBe(0n);

      // ---- C2-2: 50%-allocated project, two claims x 50 settlements of 1 EUR -> 4 PLN sharing 1 repayTx, explicit refund 50 EUR -> received=200 (NOT 300) ----
      const pC2s50 = await createProj("RC2 C2 TwoClaims 50x1EUR");
      await addPart(pC2s50, {
        partKind: "expense",
        transactionId: seeded.c2FiftyExp.expTx,
        minor: "15000",
      });
      const c2s50ClaimA = await createClaim({
        kind: "expense",
        transactionId: seeded.c2FiftyExp.expTx,
        partyAlias: "RC2FiftyA",
        principalMinor: "200",
        ownMinor: "0",
      });
      const c2s50ClaimB = await createClaim({
        kind: "expense",
        transactionId: seeded.c2FiftyExp.expTx,
        partyAlias: "RC2FiftyB",
        principalMinor: "200",
        ownMinor: "0",
      });
      for (let k = 0; k < 50; k += 25) {
        const entries = [];
        for (let j = 0; j < 25; j += 1) {
          entries.push(
            {
              day: "2026-07-05",
              kind: "bank",
              claimId: c2s50ClaimA,
              amountMinor: "1",
              currency: "EUR",
              transactionId: seeded.c2FiftyEur,
              fx: fxDto,
            },
            {
              day: "2026-07-05",
              kind: "bank",
              claimId: c2s50ClaimB,
              amountMinor: "1",
              currency: "EUR",
              transactionId: seeded.c2FiftyEur,
              fx: fxDto,
            },
          );
        }
        expect(
          (
            await app.inject({
              method: "POST",
              url: "/api/v1/personal-loans/settlements",
              headers: mutatingHeaders(u),
              payload: { entries },
            })
          ).statusCode,
        ).toBe(201);
      }
      await addPart(pC2s50, {
        partKind: "refund",
        transactionId: seeded.c2FiftyEur,
        minor: "50",
      });
      const stC2s50 = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pC2s50, "2026-07-10"),
        { pool: appPool },
      );
      expect(stC2s50.value?.received).toBe(200n);
      expect(stC2s50.value?.expected).toBe(0n);

      // ---- C2-3: 50%-allocated project, ONE claim with TWO 1 EUR -> 4 PLN pieces on shared repayTx, explicit refund 1 EUR -> received=4 (NOT 6) ----
      const pC2p2 = await createProj("RC2 C2 OneClaim 2Pieces");
      await addPart(pC2p2, {
        partKind: "expense",
        transactionId: seeded.c2OneClaimTwoPiecesExp.expTx,
        minor: "15000",
      });
      const c2p2Claim = await createClaim({
        kind: "expense",
        transactionId: seeded.c2OneClaimTwoPiecesExp.expTx,
        partyAlias: "RC2OneClaim",
        principalMinor: "8",
        ownMinor: "0",
      });
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c2p2Claim,
                  amountMinor: "1",
                  currency: "EUR",
                  transactionId: seeded.c2OneClaimTwoPiecesEur,
                  fx: fxDto,
                },
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: c2p2Claim,
                  amountMinor: "1",
                  currency: "EUR",
                  transactionId: seeded.c2OneClaimTwoPiecesEur,
                  fx: fxDto,
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);
      await addPart(pC2p2, {
        partKind: "refund",
        transactionId: seeded.c2OneClaimTwoPiecesEur,
        minor: "1",
      });
      const stC2p2 = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pC2p2, "2026-07-10"),
        { pool: appPool },
      );
      expect(stC2p2.value?.received).toBe(4n);
      expect(stC2p2.value?.expected).toBe(0n);

      // ---- C1/M1 Fixture 1: Fully allocated 30000 (15000 whole + 15000 splitB), whole claim 20000 + splitA claim 10000, whole repayment 5002 -> 5002 / 24998 ----
      const pF1 = await createProj("RC2 C1 Fix1");
      await addPart(pF1, {
        partKind: "expense",
        transactionId: seeded.c1Fix1.expTx,
        minor: "15000",
      });
      await addPart(pF1, {
        partKind: "expense",
        transactionId: seeded.c1Fix1.expTx,
        splitId: seeded.c1Fix1.splitB,
        minor: "15000",
      });
      const f1WholeClaim = await createClaim({
        kind: "expense",
        transactionId: seeded.c1Fix1.expTx,
        partyAlias: "RC2F1Whole",
        principalMinor: "20000",
        ownMinor: "0",
      });
      await createClaim({
        kind: "expense",
        transactionId: seeded.c1Fix1.expTx,
        splitId: seeded.c1Fix1.splitA,
        partyAlias: "RC2F1SplitA",
        principalMinor: "10000",
        ownMinor: "0",
      });
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: f1WholeClaim,
                  amountMinor: "5002",
                  currency: "PLN",
                  transactionId: seeded.c1Fix1Repay5002,
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);
      const stF1 = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pF1, "2026-07-10"),
        { pool: appPool },
      );
      expect(stF1.value?.received).toBe(5002n);
      expect(stF1.value?.expected).toBe(24998n);

      // ---- C1/M1 Fixture 2: Fully allocated 30000 (15000 whole + 15000 splitA), whole claim 30000, repayment 1 -> 1 / 29999 ----
      const pF2 = await createProj("RC2 C1 Fix2");
      await addPart(pF2, {
        partKind: "expense",
        transactionId: seeded.c1Fix2.expTx,
        minor: "15000",
      });
      await addPart(pF2, {
        partKind: "expense",
        transactionId: seeded.c1Fix2.expTx,
        splitId: seeded.c1Fix2.splitA,
        minor: "15000",
      });
      const f2WholeClaim = await createClaim({
        kind: "expense",
        transactionId: seeded.c1Fix2.expTx,
        partyAlias: "RC2F2Whole",
        principalMinor: "30000",
        ownMinor: "0",
      });
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: f2WholeClaim,
                  amountMinor: "1",
                  currency: "PLN",
                  transactionId: seeded.c1Fix2Repay1,
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);
      const stF2 = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pF2, "2026-07-10"),
        { pool: appPool },
      );
      expect(stF2.value?.received).toBe(1n);
      expect(stF2.value?.expected).toBe(29999n);

      // ---- C1/M1 Fixture 3: Half allocated (7500 whole + 7500 splitA), whole claim 30000, repayment 10002 -> 5001 / 9999 ----
      const pF3 = await createProj("RC2 C1 Fix3");
      await addPart(pF3, {
        partKind: "expense",
        transactionId: seeded.c1Fix3.expTx,
        minor: "7500",
      });
      await addPart(pF3, {
        partKind: "expense",
        transactionId: seeded.c1Fix3.expTx,
        splitId: seeded.c1Fix3.splitA,
        minor: "7500",
      });
      const f3WholeClaim = await createClaim({
        kind: "expense",
        transactionId: seeded.c1Fix3.expTx,
        partyAlias: "RC2F3Whole",
        principalMinor: "30000",
        ownMinor: "0",
      });
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: f3WholeClaim,
                  amountMinor: "10002",
                  currency: "PLN",
                  transactionId: seeded.c1Fix3Repay10002,
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);
      const stF3 = await withScope(
        u.ctx,
        (tx) => getProjectStatus(tx, pF3, "2026-07-10"),
        { pool: appPool },
      );
      expect(stF3.value?.received).toBe(5001n);
      expect(stF3.value?.expected).toBe(9999n);

      // ---- Mixed-currency shared EUR partial refund conservation (recheck-3 C2) ----
      // PLN project, shared EUR repayment: 200 EUR -> 800 PLN & 100 EUR -> 100 USD (USD = 4 PLN).
      // Explicit refund 100 EUR or 200 EUR MUST yield received === 1200n at BOTH 100% and 50% allocation!
      const usdToPln4: Quote = {
        instrument: "USD/PLN",
        currency: "PLN",
        value: { n: 4n, d: 1n },
        at: "2026-07-01T12:00:00.000Z",
        source: "nbp:table_a",
        basis: "fixing",
      };
      const fxEurToUsd1 = {
        instrument: "EUR/USD",
        currency: "USD",
        n: "1",
        d: "1",
        at: "2026-07-05T12:00:00.000Z",
        source: "nbp:table_a",
        basis: "fixing" as const,
      };
      const mixedSeed = await withScope(
        u.ctx,
        async (tx) => {
          const plnAcc = (
            await tx.client.query<{ id: string }>(
              "SELECT id FROM public.accounts WHERE workspace_id = $1::uuid AND name = 'RC2 PLN' LIMIT 1",
              [u.ctx.workspace_id],
            )
          ).rows[0]!.id;
          const eurAcc = (
            await tx.client.query<{ id: string }>(
              "SELECT id FROM public.accounts WHERE workspace_id = $1::uuid AND name = 'RC2 EUR' LIMIT 1",
              [u.ctx.workspace_id],
            )
          ).rows[0]!.id;
          const usdAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'RC2 USD', 'checking', 'USD', 500000, '2026-01-01')
               RETURNING id`,
              [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
            )
          ).rows[0]!.id;
          const catId = (
            await tx.client.query<{ id: string }>(
              "SELECT id FROM public.categories WHERE workspace_id = $1::uuid AND name = 'RC2 Cat' LIMIT 1",
              [u.ctx.workspace_id],
            )
          ).rows[0]!.id;

          const mkMixedSet = async (tag: string, scale: 1n | 2n) => {
            const plnExp = await post(
              tx,
              plnAcc,
              {
                sourceId: null,
                booked: "2026-07-01",
                occurred: "2026-07-01",
                amount: { minor: -800n * scale, currency: "PLN" },
                payee: `MixPln ${tag}`,
                title: `MixPln ${tag}`,
              },
              plnIdentity,
              { categoryId: catId },
            );
            const usdExp = await post(
              tx,
              usdAcc,
              {
                sourceId: null,
                booked: "2026-07-01",
                occurred: "2026-07-01",
                amount: { minor: -100n * scale, currency: "USD" },
                payee: `MixUsd ${tag}`,
                title: `MixUsd ${tag}`,
              },
              usdToPln4,
              { categoryId: catId },
            );
            const eurRepay = await post(
              tx,
              eurAcc,
              {
                sourceId: null,
                booked: "2026-07-05",
                occurred: "2026-07-05",
                amount: { minor: 300n * scale, currency: "EUR" },
                payee: `MixEur ${tag}`,
                title: `MixEur ${tag}`,
              },
              eurToPln4,
              { categoryId: catId },
            );
            return { plnExp, usdExp, eurRepay };
          };

          return {
            full100: await mkMixedSet("Full100", 1n),
            full200: await mkMixedSet("Full200", 1n),
            half100: await mkMixedSet("Half100", 2n),
            half200: await mkMixedSet("Half200", 2n),
          };
        },
        { pool: appPool },
      );

      for (const tc of [
        { label: "Full-100EUR", set: mixedSeed.full100, scale: 1n, explicitEur: "100" },
        { label: "Full-200EUR", set: mixedSeed.full200, scale: 1n, explicitEur: "200" },
        { label: "Half-100EUR", set: mixedSeed.half100, scale: 2n, explicitEur: "100" },
        { label: "Half-200EUR", set: mixedSeed.half200, scale: 2n, explicitEur: "200" },
      ] as const) {
        const pMix = await createProj(`RC3 Mixed ${tc.label}`);
        await addPart(pMix, {
          partKind: "expense",
          transactionId: tc.set.plnExp,
          minor: "800",
        });
        await addPart(pMix, {
          partKind: "expense",
          transactionId: tc.set.usdExp,
          minor: "100",
        });
        const plnClaimId = await createClaim({
          kind: "expense",
          transactionId: tc.set.plnExp,
          partyAlias: `MixPln-${tc.label}`,
          principalMinor: (800n * tc.scale).toString(10),
          ownMinor: "0",
        });
        const usdClaimId = await createClaim({
          kind: "expense",
          transactionId: tc.set.usdExp,
          partyAlias: `MixUsd-${tc.label}`,
          principalMinor: (100n * tc.scale).toString(10),
          ownMinor: "0",
        });
        expect(
          (
            await app.inject({
              method: "POST",
              url: "/api/v1/personal-loans/settlements",
              headers: mutatingHeaders(u),
              payload: {
                entries: [
                  {
                    day: "2026-07-05",
                    kind: "bank",
                    claimId: plnClaimId,
                    amountMinor: (200n * tc.scale).toString(10),
                    currency: "EUR",
                    transactionId: tc.set.eurRepay,
                    fx: fxDto,
                  },
                  {
                    day: "2026-07-05",
                    kind: "bank",
                    claimId: usdClaimId,
                    amountMinor: (100n * tc.scale).toString(10),
                    currency: "EUR",
                    transactionId: tc.set.eurRepay,
                    fx: fxEurToUsd1,
                  },
                ],
              },
            })
          ).statusCode,
        ).toBe(201);
        await addPart(pMix, {
          partKind: "refund",
          transactionId: tc.set.eurRepay,
          minor: tc.explicitEur,
        });
        const stMix = await withScope(
          u.ctx,
          (tx) => getProjectStatus(tx, pMix, "2026-07-10"),
          { pool: appPool },
        );
        expect(stMix.complete, tc.label).toBe(true);
        expect(stMix.value?.received, tc.label).toBe(1200n);
        expect(stMix.value?.expected, tc.label).toBe(0n);
      }

      // ---- Fractional-cap mixed-currency conservation (recheck-4 C2) ----
      // Shared 2 EUR repayment: 1 EUR -> 4 PLN & 1 EUR -> 2 GBP (1 GBP = 2 PLN).
      // Project allocates 3 PLN (0.75 EUR) + 1 GBP (0.50 EUR); explicit refund 1 EUR -> received === 5n in BOTH claim orders!
      const gbpToPln2: Quote = {
        instrument: "GBP/PLN",
        currency: "PLN",
        value: { n: 2n, d: 1n },
        at: "2026-07-01T12:00:00.000Z",
        source: "nbp:table_a",
        basis: "fixing",
      };
      const fxEurToGbp2 = {
        instrument: "EUR/GBP",
        currency: "GBP",
        n: "2",
        d: "1",
        at: "2026-07-05T12:00:00.000Z",
        source: "nbp:table_a",
        basis: "fixing" as const,
      };
      const fracSeed = await withScope(
        u.ctx,
        async (tx) => {
          const plnAcc = (
            await tx.client.query<{ id: string }>(
              "SELECT id FROM public.accounts WHERE workspace_id = $1::uuid AND name = 'RC2 PLN' LIMIT 1",
              [u.ctx.workspace_id],
            )
          ).rows[0]!.id;
          const eurAcc = (
            await tx.client.query<{ id: string }>(
              "SELECT id FROM public.accounts WHERE workspace_id = $1::uuid AND name = 'RC2 EUR' LIMIT 1",
              [u.ctx.workspace_id],
            )
          ).rows[0]!.id;
          const gbpAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'RC2 GBP', 'checking', 'GBP', 500000, '2026-01-01')
               RETURNING id`,
              [u.ctx.workspace_id, u.privateScopeId, u.ctx.user_id],
            )
          ).rows[0]!.id;
          const catId = (
            await tx.client.query<{ id: string }>(
              "SELECT id FROM public.categories WHERE workspace_id = $1::uuid AND name = 'RC2 Cat' LIMIT 1",
              [u.ctx.workspace_id],
            )
          ).rows[0]!.id;

          const mkFracSet = async (tag: string) => {
            const plnExp = await post(
              tx,
              plnAcc,
              {
                sourceId: null,
                booked: "2026-07-01",
                occurred: "2026-07-01",
                amount: { minor: -4n, currency: "PLN" },
                payee: `FracPln ${tag}`,
                title: `FracPln ${tag}`,
              },
              plnIdentity,
              { categoryId: catId },
            );
            const gbpExp = await post(
              tx,
              gbpAcc,
              {
                sourceId: null,
                booked: "2026-07-01",
                occurred: "2026-07-01",
                amount: { minor: -2n, currency: "GBP" },
                payee: `FracGbp ${tag}`,
                title: `FracGbp ${tag}`,
              },
              gbpToPln2,
              { categoryId: catId },
            );
            const eurRepay = await post(
              tx,
              eurAcc,
              {
                sourceId: null,
                booked: "2026-07-05",
                occurred: "2026-07-05",
                amount: { minor: 2n, currency: "EUR" },
                payee: `FracEur ${tag}`,
                title: `FracEur ${tag}`,
              },
              eurToPln4,
              { categoryId: catId },
            );
            return { plnExp, gbpExp, eurRepay };
          };

          return {
            fwd: await mkFracSet("Fwd"),
            rev: await mkFracSet("Rev"),
            fwd12: await mkFracSet("Fwd12"),
            rev12: await mkFracSet("Rev12"),
          };
        },
        { pool: appPool },
      );

      for (const tc of [
        { label: "FracCap-3PLN-1GBP", set: fracSeed.fwd, plnMinor: "3", gbpMinor: "1", reverse: false },
        { label: "FracCap-1GBP-3PLN", set: fracSeed.rev, plnMinor: "3", gbpMinor: "1", reverse: true },
        { label: "FracCap-1PLN-2GBP", set: fracSeed.fwd12, plnMinor: "1", gbpMinor: "2", reverse: false },
        { label: "FracCap-2GBP-1PLN", set: fracSeed.rev12, plnMinor: "1", gbpMinor: "2", reverse: true },
      ] as const) {
        const pFrac = await createProj(`RC4 ${tc.label}`);
        await addPart(pFrac, {
          partKind: "expense",
          transactionId: tc.set.plnExp,
          minor: tc.plnMinor,
        });
        await addPart(pFrac, {
          partKind: "expense",
          transactionId: tc.set.gbpExp,
          minor: tc.gbpMinor,
        });
        let plnClaimId = "";
        let gbpClaimId = "";
        if (!tc.reverse) {
          plnClaimId = await createClaim({
            kind: "expense",
            transactionId: tc.set.plnExp,
            partyAlias: `FracPln-${tc.label}`,
            principalMinor: "4",
            ownMinor: "0",
          });
          gbpClaimId = await createClaim({
            kind: "expense",
            transactionId: tc.set.gbpExp,
            partyAlias: `FracGbp-${tc.label}`,
            principalMinor: "2",
            ownMinor: "0",
          });
        } else {
          gbpClaimId = await createClaim({
            kind: "expense",
            transactionId: tc.set.gbpExp,
            partyAlias: `FracGbp-${tc.label}`,
            principalMinor: "2",
            ownMinor: "0",
          });
          plnClaimId = await createClaim({
            kind: "expense",
            transactionId: tc.set.plnExp,
            partyAlias: `FracPln-${tc.label}`,
            principalMinor: "4",
            ownMinor: "0",
          });
        }
        const entries = tc.reverse
          ? [
              {
                day: "2026-07-05",
                kind: "bank",
                claimId: gbpClaimId,
                amountMinor: "1",
                currency: "EUR",
                transactionId: tc.set.eurRepay,
                fx: fxEurToGbp2,
              },
              {
                day: "2026-07-05",
                kind: "bank",
                claimId: plnClaimId,
                amountMinor: "1",
                currency: "EUR",
                transactionId: tc.set.eurRepay,
                fx: fxDto,
              },
            ]
          : [
              {
                day: "2026-07-05",
                kind: "bank",
                claimId: plnClaimId,
                amountMinor: "1",
                currency: "EUR",
                transactionId: tc.set.eurRepay,
                fx: fxDto,
              },
              {
                day: "2026-07-05",
                kind: "bank",
                claimId: gbpClaimId,
                amountMinor: "1",
                currency: "EUR",
                transactionId: tc.set.eurRepay,
                fx: fxEurToGbp2,
              },
            ];
        expect(
          (
            await app.inject({
              method: "POST",
              url: "/api/v1/personal-loans/settlements",
              headers: mutatingHeaders(u),
              payload: { entries },
            })
          ).statusCode,
        ).toBe(201);
        const stFracBefore = await withScope(
          u.ctx,
          (tx) => getProjectStatus(tx, pFrac, "2026-07-10"),
          { pool: appPool },
        );
        expect(stFracBefore.complete, `${tc.label}-0EUR`).toBe(true);
        expect(stFracBefore.value?.received, `${tc.label}-0EUR`).toBe(5n);
        expect(stFracBefore.value?.expected, `${tc.label}-0EUR`).toBe(0n);

        await addPart(pFrac, {
          partKind: "refund",
          transactionId: tc.set.eurRepay,
          minor: "1",
        });
        const stFrac = await withScope(
          u.ctx,
          (tx) => getProjectStatus(tx, pFrac, "2026-07-10"),
          { pool: appPool },
        );
        expect(stFrac.complete, `${tc.label}-1EUR`).toBe(true);
        expect(stFrac.value?.received, `${tc.label}-1EUR`).toBe(5n);
        expect(stFrac.value?.expected, `${tc.label}-1EUR`).toBe(0n);
      }

      // ---- Recheck-6 Finding 1 & Finding 2 regressions ----
      // Finding 1: EUR workspace base + EUR project (4 PLN = 1 EUR), so EVERY 1 PLN piece rounds
      // to 0 EUR in BOTH project AND base currency. A 4 PLN claim settled via four 1 PLN pieces
      // shares an 8 PLN repayment tx with a 1 EUR claim settled for 4 PLN. Explicit refund of 4 PLN
      // MUST still yield received === 2n EUR in BOTH claim orders!
      // Finding 2: EUR project, PLN base. Fully repaid 8 PLN expense worth 2 EUR, explicit refund
      // of 7 PLN worth 2 EUR (uncovered 1 PLN rounds to 0 EUR) -> baseReceivedMinor MUST be "8"!
      const fxPlnToEur4 = {
        instrument: "PLN/EUR",
        currency: "EUR",
        n: "1",
        d: "4",
        at: "2026-07-05T12:00:00.000Z",
        source: "nbp:table_a",
        basis: "fixing" as const,
      };
      const eurIdentity: Quote = {
        instrument: "EUR/EUR",
        currency: "EUR",
        value: { n: 1n, d: 1n },
        at: "2026-07-01T12:00:00.000Z",
        source: "identity",
        basis: "fixing",
      };
      const plnToEur4Quote: Quote = {
        instrument: "PLN/EUR",
        currency: "EUR",
        value: { n: 1n, d: 4n },
        at: "2026-07-01T12:00:00.000Z",
        source: "nbp:table_a",
        basis: "fixing",
      };

      // Dedicated EUR-base workspace for Finding 1 so pieceProj === 0n AND pieceBase === 0n
      const uEur = await signUpUser(app, "recheck6-eur-base");
      await adminPool.query(
        "UPDATE public.workspaces SET base_currency = 'EUR' WHERE id = $1::uuid",
        [uEur.workspaceId],
      );
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/api/v1/modules",
            headers: mutatingHeaders(uEur),
            payload: { enabledModules: ["projects", "personal_loans"] },
          })
        ).statusCode,
      ).toBe(200);

      const rc6EurSeed = await withScope(
        uEur.ctx,
        async (tx) => {
          const plnAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'RC6EUR PLN', 'checking', 'PLN', 500000, '2026-01-01')
               RETURNING id`,
              [uEur.ctx.workspace_id, uEur.privateScopeId, uEur.ctx.user_id],
            )
          ).rows[0]!.id;
          const eurAcc = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'RC6EUR EUR', 'checking', 'EUR', 500000, '2026-01-01')
               RETURNING id`,
              [uEur.ctx.workspace_id, uEur.privateScopeId, uEur.ctx.user_id],
            )
          ).rows[0]!.id;
          const catId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.categories (
                 workspace_id, scope_id, owner_user_id, visibility, name, kind
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'RC6EUR Cat', 'expense')
               RETURNING id`,
              [uEur.ctx.workspace_id, uEur.privateScopeId, uEur.ctx.user_id],
            )
          ).rows[0]!.id;

          const mkZeroPieceSet = async (tag: string) => {
            const plnExp4 = await post(
              tx,
              plnAcc,
              {
                sourceId: null,
                booked: "2026-07-01",
                occurred: "2026-07-01",
                amount: { minor: -4n, currency: "PLN" },
                payee: `RC6Pln4 ${tag}`,
                title: `RC6Pln4 ${tag}`,
              },
              plnToEur4Quote,
              { categoryId: catId },
            );
            const eurExp1 = await post(
              tx,
              eurAcc,
              {
                sourceId: null,
                booked: "2026-07-01",
                occurred: "2026-07-01",
                amount: { minor: -1n, currency: "EUR" },
                payee: `RC6Eur1 ${tag}`,
                title: `RC6Eur1 ${tag}`,
              },
              eurIdentity,
              { categoryId: catId },
            );
            const plnRepay8 = await post(
              tx,
              plnAcc,
              {
                sourceId: null,
                booked: "2026-07-05",
                occurred: "2026-07-05",
                amount: { minor: 8n, currency: "PLN" },
                payee: `RC6Repay8 ${tag}`,
                title: `RC6Repay8 ${tag}`,
              },
              plnToEur4Quote,
              { categoryId: catId },
            );
            return { plnExp4, eurExp1, plnRepay8 };
          };

          return {
            zpFwd: await mkZeroPieceSet("Fwd"),
            zpRev: await mkZeroPieceSet("Rev"),
          };
        },
        { pool: appPool },
      );

      for (const tc of [
        { label: "RC6-ZeroPiece-PLN-EUR", set: rc6EurSeed.zpFwd, reverse: false },
        { label: "RC6-ZeroPiece-EUR-PLN", set: rc6EurSeed.zpRev, reverse: true },
      ] as const) {
        const pZpRes = await app.inject({
          method: "POST",
          url: "/api/v1/projects",
          headers: mutatingHeaders(uEur),
          payload: {
            visibility: "private",
            name: tc.label,
            currency: "EUR",
            budgetMinor: "100",
          },
        });
        expect(pZpRes.statusCode, pZpRes.body).toBe(201);
        const pZp = (pZpRes.json() as { project: { id: string } }).project.id;

        expect(
          (
            await app.inject({
              method: "POST",
              url: `/api/v1/projects/${pZp}/parts`,
              headers: mutatingHeaders(uEur),
              payload: {
                partKind: "expense",
                transactionId: tc.set.plnExp4,
                minor: "4",
              },
            })
          ).statusCode,
        ).toBe(201);
        expect(
          (
            await app.inject({
              method: "POST",
              url: `/api/v1/projects/${pZp}/parts`,
              headers: mutatingHeaders(uEur),
              payload: {
                partKind: "expense",
                transactionId: tc.set.eurExp1,
                minor: "1",
              },
            })
          ).statusCode,
        ).toBe(201);

        const mkEurClaim = async (payload: Record<string, unknown>) => {
          const res = await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans",
            headers: mutatingHeaders(uEur),
            payload,
          });
          expect(res.statusCode, res.body).toBe(201);
          return (res.json() as { claims: Array<{ id: string }> }).claims[0]!.id;
        };

        let plnClaimId = "";
        let eurClaimId = "";
        if (!tc.reverse) {
          plnClaimId = await mkEurClaim({
            kind: "expense",
            transactionId: tc.set.plnExp4,
            partyAlias: `RC6Pln-${tc.label}`,
            principalMinor: "4",
            ownMinor: "0",
          });
          eurClaimId = await mkEurClaim({
            kind: "expense",
            transactionId: tc.set.eurExp1,
            partyAlias: `RC6Eur-${tc.label}`,
            principalMinor: "1",
            ownMinor: "0",
          });
        } else {
          eurClaimId = await mkEurClaim({
            kind: "expense",
            transactionId: tc.set.eurExp1,
            partyAlias: `RC6Eur-${tc.label}`,
            principalMinor: "1",
            ownMinor: "0",
          });
          plnClaimId = await mkEurClaim({
            kind: "expense",
            transactionId: tc.set.plnExp4,
            partyAlias: `RC6Pln-${tc.label}`,
            principalMinor: "4",
            ownMinor: "0",
          });
        }
        const fourPlnPieces = [0, 1, 2, 3].map(() => ({
          day: "2026-07-05",
          kind: "bank" as const,
          claimId: plnClaimId,
          amountMinor: "1",
          currency: "PLN",
          transactionId: tc.set.plnRepay8,
        }));
        const oneEurPiece = {
          day: "2026-07-05",
          kind: "bank" as const,
          claimId: eurClaimId,
          amountMinor: "4",
          currency: "PLN",
          transactionId: tc.set.plnRepay8,
          fx: fxPlnToEur4,
        };
        expect(
          (
            await app.inject({
              method: "POST",
              url: "/api/v1/personal-loans/settlements",
              headers: mutatingHeaders(uEur),
              payload: {
                entries: tc.reverse
                  ? [oneEurPiece, ...fourPlnPieces]
                  : [...fourPlnPieces, oneEurPiece],
              },
            })
          ).statusCode,
        ).toBe(201);
        expect(
          (
            await app.inject({
              method: "POST",
              url: `/api/v1/projects/${pZp}/parts`,
              headers: mutatingHeaders(uEur),
              payload: {
                partKind: "refund",
                transactionId: tc.set.plnRepay8,
                minor: "4",
              },
            })
          ).statusCode,
        ).toBe(201);
        const stZp = await withScope(
          uEur.ctx,
          (tx) => getProjectStatus(tx, pZp, "2026-07-10"),
          { pool: appPool },
        );
        expect(stZp.complete, tc.label).toBe(true);
        expect(stZp.value?.received, tc.label).toBe(2n);
        expect(stZp.value?.expected, tc.label).toBe(0n);
      }

      const rc6Seed = await withScope(
        u.ctx,
        async (tx) => {
          const plnAcc = (
            await tx.client.query<{ id: string }>(
              "SELECT id FROM public.accounts WHERE workspace_id = $1::uuid AND name = 'RC2 PLN' LIMIT 1",
              [u.ctx.workspace_id],
            )
          ).rows[0]!.id;
          const catId = (
            await tx.client.query<{ id: string }>(
              "SELECT id FROM public.categories WHERE workspace_id = $1::uuid AND name = 'RC2 Cat' LIMIT 1",
              [u.ctx.workspace_id],
            )
          ).rows[0]!.id;

          const baseExp8 = await post(
            tx,
            plnAcc,
            {
              sourceId: null,
              booked: "2026-07-01",
              occurred: "2026-07-01",
              amount: { minor: -8n, currency: "PLN" },
              payee: "RC6BaseExp8",
              title: "RC6BaseExp8",
            },
            plnIdentity,
            { categoryId: catId },
          );
          const baseRepay8 = await post(
            tx,
            plnAcc,
            {
              sourceId: null,
              booked: "2026-07-05",
              occurred: "2026-07-05",
              amount: { minor: 8n, currency: "PLN" },
              payee: "RC6BaseRepay8",
              title: "RC6BaseRepay8",
            },
            plnIdentity,
            { categoryId: catId },
          );

          return {
            baseExp8,
            baseRepay8,
          };
        },
        { pool: appPool },
      );

      const createEurProj = async (name: string) => {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/projects",
          headers: mutatingHeaders(u),
          payload: {
            visibility: "private",
            name,
            currency: "EUR",
            budgetMinor: "100",
          },
        });
        expect(res.statusCode, res.body).toBe(201);
        return (res.json() as { project: { id: string } }).project.id;
      };

      // Finding 2: EUR project / PLN base, 8 PLN expense (2 EUR), explicit 7 PLN refund (2 EUR),
      // uncovered 1 PLN rounds to 0 EUR -> baseReceivedMinor MUST be "8" (NOT "7")!
      const pBaseRes = await createEurProj("RC6-BaseResidual");
      await addPart(pBaseRes, {
        partKind: "expense",
        transactionId: rc6Seed.baseExp8,
        minor: "8",
      });
      const baseClaimId = await createClaim({
        kind: "expense",
        transactionId: rc6Seed.baseExp8,
        partyAlias: "RC6BaseFriend",
        principalMinor: "8",
        ownMinor: "0",
      });
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/personal-loans/settlements",
            headers: mutatingHeaders(u),
            payload: {
              entries: [
                {
                  day: "2026-07-05",
                  kind: "bank",
                  claimId: baseClaimId,
                  amountMinor: "8",
                  currency: "PLN",
                  transactionId: rc6Seed.baseRepay8,
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(201);
      await addPart(pBaseRes, {
        partKind: "refund",
        transactionId: rc6Seed.baseRepay8,
        minor: "7",
      });
      const statusHttp = await app.inject({
        method: "GET",
        url: `/api/v1/projects/${pBaseRes}/status?asOf=2026-07-10`,
        headers: { cookie: u.jar.header() },
      });
      expect(statusHttp.statusCode, statusHttp.body).toBe(200);
      const statusJson = statusHttp.json() as {
        report: { value: { received: string } | null };
        actualSummary: { receivedMinor: string; baseReceivedMinor: string };
      };
      expect(statusJson.report.value?.received).toBe("2");
      expect(statusJson.actualSummary.receivedMinor).toBe("2");
      expect(statusJson.actualSummary.baseReceivedMinor).toBe("8");
    } finally {
      await app.close();
    }
  }, 90_000);
});
