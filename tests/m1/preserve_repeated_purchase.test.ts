import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { post } from "../../packages/core/src/ledger.js";
import type { BankRow, Quote } from "../../packages/core/src/ports.js";
import {
  computeTransactionFingerprint,
  confirmTransferPair,
  detectTransfers,
  normalizeFingerprintText,
  pair,
  pairDetailed,
  previewReconcile,
  reconcile,
  reconcileDetailed,
  summarizeCashflow,
  unpairTransfer,
} from "../../packages/core/src/reconcile.js";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../../packages/core/src/types.js";
import { NbpTableAProvider } from "../../packages/country-packs/pl/fx.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import {
  createOfflineMockAgent,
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

describe("M1-12 · Normalized SHA-256 fingerprint", () => {
  it("normalizes case, Polish diacritics (including ł/Ł), punctuation, and whitespace deterministically", async () => {
    expect(normalizeFingerprintText("  Kawiarnia   Złota — Żółć! ")).toBe(
      "kawiarnia zlota zolc",
    );
    expect(normalizeFingerprintText("KAWIARNIA ZLOTA ZOLC")).toBe(
      "kawiarnia zlota zolc",
    );

    const accountId = crypto.randomUUID();
    const fpCsv = await computeTransactionFingerprint({
      accountId,
      currency: "PLN",
      amountMinor: -1200n,
      payee: "Kawiarnia Złota",
      title: "Kawa — Espresso!",
    });
    const fpPsd2 = await computeTransactionFingerprint({
      accountId: accountId.toUpperCase(),
      currency: "pln",
      amountMinor: -1200n,
      payee: "  KAWIARNIA   ZLOTA ",
      title: "kawa espresso",
    });

    expect(fpCsv).toMatch(/^[0-9a-f]{64}$/);
    expect(fpPsd2).toBe(fpCsv);

    const fpDifferentAmount = await computeTransactionFingerprint({
      accountId,
      currency: "PLN",
      amountMinor: -1201n,
      payee: "Kawiarnia Złota",
      title: "Kawa — Espresso!",
    });
    expect(fpDifferentAmount).not.toBe(fpCsv);

    const fpDifferentAccount = await computeTransactionFingerprint({
      accountId: crypto.randomUUID(),
      currency: "PLN",
      amountMinor: -1200n,
      payee: "Kawiarnia Złota",
      title: "Kawa — Espresso!",
    });
    expect(fpDifferentAccount).not.toBe(fpCsv);
  });
});

describe("M1-12 · Deduplication, repeated purchases, conflicts, transfer pairing & cross-scope isolation (PG 18.7 + API)", () => {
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
  let onNbpFetchProbe: (() => Promise<void>) | null = null;
  let nbpFetchCount = 0;

  async function signUpUser(name: string): Promise<{
    userId: string;
    workspaceId: string;
    jar: Map<string, string>;
    csrfToken: string;
  }> {
    const email = `rec-${crypto.randomBytes(6).toString("hex")}@tresorium.test`;
    const password = `RecTest!-${crypto.randomBytes(8).toString("hex")}`;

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

  async function createAccountViaApi(
    user: { jar: Map<string, string>; csrfToken: string },
    input: {
      name: string;
      kind?: "checking" | "savings" | "cash" | "credit" | "payment" | "subaccount";
      currency?: string;
      visibility?: "shared" | "private";
      openingBalanceMinor?: string;
      openingBalanceOn?: string;
    },
    extraHeaders: Record<string, string> = {},
  ): Promise<{ id: string; scopeId: string; visibility: string }> {
    const res = await apiPost(
      user,
      "/api/v1/accounts",
      {
        name: input.name,
        kind: input.kind ?? "checking",
        currency: input.currency ?? "PLN",
        visibility: input.visibility ?? "shared",
        openingBalanceMinor: input.openingBalanceMinor ?? "0",
        openingBalanceOn: input.openingBalanceOn ?? "2025-01-01",
      },
      `acc-${crypto.randomUUID()}`,
      extraHeaders,
    );
    expect(res.statusCode).toBe(201);
    return (
      res.json() as {
        account: { id: string; scopeId: string; visibility: string };
      }
    ).account;
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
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
      .reply(async () => {
        nbpFetchCount += 1;
        if (onNbpFetchProbe) {
          await onNbpFetchProbe();
        }
        return {
          statusCode: 200,
          data: NBP_FIXTURE_USD_41512,
          responseOptions: {
            headers: { "content-type": "application/json" },
          },
        };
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

  it("preserve_repeated_purchase: keeps two -1200n coffees across file re-import and PSD2 booking 2 days later, zeroes confirmed transfer spending, and leaves ambiguous pairs proposed", async () => {
    const owner = await signUpUser("Coffee Owner");
    const ctx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };

    const checking = await createAccountViaApi(owner, {
      name: "Checking PLN",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
    });
    const savings = await createAccountViaApi(owner, {
      name: "Savings PLN",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
    });
    const vault = await createAccountViaApi(owner, {
      name: "Reserve PLN",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
    });

    const csvCoffees: BankRow[] = [
      {
        sourceId: null,
        booked: "2025-01-03",
        occurred: "2025-01-03",
        amount: { minor: -1200n, currency: "PLN" },
        payee: "Kawiarnia Złota",
        title: "Kawa latte",
      },
      {
        sourceId: null,
        booked: "2025-01-03",
        occurred: "2025-01-03",
        amount: { minor: -1200n, currency: "PLN" },
        payee: "Kawiarnia Złota",
        title: "Kawa latte",
      },
    ];

    const psd2CoffeesTwoDaysLater: BankRow[] = [
      {
        sourceId: "psd2-coffee-001",
        booked: "2025-01-05",
        occurred: "2025-01-03",
        amount: { minor: -1200n, currency: "PLN" },
        payee: "KAWIARNIA ZLOTA",
        title: "kawa   latte",
      },
      {
        sourceId: "psd2-coffee-002",
        booked: "2025-01-05",
        occurred: "2025-01-03",
        amount: { minor: -1200n, currency: "PLN" },
        payee: "KAWIARNIA ZLOTA",
        title: "kawa   latte",
      },
    ];

    await withScope(
      ctx,
      async (tx) => {
        // 1. Initial CSV import with two identical coffees -> BOTH preserved
        const firstIds = await reconcile(tx, checking.id, csvCoffees);
        expect(firstIds).toHaveLength(2);

        // 2. Re-import exact same file -> 0 newly posted
        const replayIds = await reconcile(tx, checking.id, csvCoffees);
        expect(replayIds).toHaveLength(0);

        // 3. PSD2 booking arrives 2 days later with sourceIds & normalized text differences -> 0 newly posted
        const psd2Ids = await reconcile(
          tx,
          checking.id,
          psd2CoffeesTwoDaysLater,
        );
        expect(psd2Ids).toHaveLength(0);

        const purchasesRes = await tx.client.query<{
          id: string;
          amount_minor: string;
          source_id: string | null;
          fingerprint: string | null;
        }>(
          `SELECT id, amount_minor::text AS amount_minor, source_id, fingerprint
           FROM public.transactions
           WHERE account_id = $1::uuid
             AND status = 'posted'
           ORDER BY created_at ASC, id ASC`,
          [checking.id],
        );
        const purchases = purchasesRes.rows;
        expect(purchases).toHaveLength(2);
        expect(purchases.map((p) => BigInt(p.amount_minor))).toEqual([
          -1200n,
          -1200n,
        ]);
        // PSD2 sourceIds backfilled onto the two previously source_id-less rows
        expect(purchases.map((p) => p.source_id).sort()).toEqual([
          "psd2-coffee-001",
          "psd2-coffee-002",
        ]);
        expect(purchases[0]!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
        expect(purchases[1]!.fingerprint).toBe(purchases[0]!.fingerprint);

        // 4. Subsequent PSD2 sync with a 3rd identical coffee -> posts ONLY the 3rd coffee
        const thirdPsd2Ids = await reconcile(tx, checking.id, [
          ...psd2CoffeesTwoDaysLater,
          {
            sourceId: "psd2-coffee-003",
            booked: "2025-01-05",
            occurred: "2025-01-03",
            amount: { minor: -1200n, currency: "PLN" },
            payee: "KAWIARNIA ZLOTA",
            title: "kawa latte",
          },
        ]);
        expect(thirdPsd2Ids).toHaveLength(1);

        // 4b. Re-importing original source_id-less CSV AFTER PSD2 backfilled sourceIds -> still 0 new rows
        const csvAfterPsd2Ids = await reconcile(tx, checking.id, csvCoffees);
        expect(csvAfterPsd2Ids).toHaveLength(0);

        // 5. Coffee 4 days later (outside ±3d window) with no sourceId -> posted as new 4th purchase
        const outsideWindowIds = await reconcile(tx, checking.id, [
          {
            sourceId: null,
            booked: "2025-01-10",
            occurred: "2025-01-10",
            amount: { minor: -1200n, currency: "PLN" },
            payee: "Kawiarnia Złota",
            title: "Kawa latte",
          },
        ]);
        expect(outsideWindowIds).toHaveLength(1);
      },
      { pool: appPool },
    );

    // Transfer -5000/+5000 on clean accounts -> spending = 0n; ambiguous pair stays proposed
    const transferOwner = await signUpUser("Transfer Owner");
    const tCtx = {
      workspace_id: transferOwner.workspaceId,
      user_id: transferOwner.userId,
      role: "owner" as const,
    };
    const tChecking = await createAccountViaApi(transferOwner, {
      name: "T Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
    });
    const tSavings = await createAccountViaApi(transferOwner, {
      name: "T Savings",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
    });
    const tReserve = await createAccountViaApi(transferOwner, {
      name: "T Reserve",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
    });

    await withScope(
      tCtx,
      async (tx) => {
        const outIds = await reconcile(tx, tChecking.id, [
          {
            sourceId: "tr-out-1",
            booked: "2025-01-03",
            occurred: "2025-01-03",
            amount: { minor: -5000n, currency: "PLN" },
            payee: "Own Savings",
            title: "Monthly transfer",
          },
        ]);
        const inIds = await reconcile(tx, tSavings.id, [
          {
            sourceId: "tr-in-1",
            booked: "2025-01-04",
            occurred: "2025-01-03",
            amount: { minor: 5000n, currency: "PLN" },
            payee: "Own Checking",
            title: "Monthly transfer",
          },
        ]);
        expect(outIds).toHaveLength(1);
        expect(inIds).toHaveLength(1);

        const confirmedPairs = await tx.client.query<{
          id: string;
          left_transaction_id: string;
          right_transaction_id: string;
          status: string;
          fee_minor: string | null;
        }>(
          `SELECT id, left_transaction_id, right_transaction_id, status, fee_minor::text AS fee_minor
           FROM public.transfer_pairs
           WHERE left_transaction_id = $1::uuid`,
          [outIds[0]!],
        );
        expect(confirmedPairs.rows).toHaveLength(1);
        expect(confirmedPairs.rows[0]!.status).toBe("confirmed");
        expect(confirmedPairs.rows[0]!.right_transaction_id).toBe(inIds[0]);
        expect(confirmedPairs.rows[0]!.fee_minor).toBeNull();

        const { spending, income } = await summarizeCashflow(tx);
        expect(spending).toBe(0n);
        expect(income).toBe(0n);

        // Unpair restores spending & income statistics immediately
        await unpairTransfer(tx, confirmedPairs.rows[0]!.id);
        const afterUnpair = await summarizeCashflow(tx);
        expect(afterUnpair.spending).toBe(5000n);
        expect(afterUnpair.income).toBe(5000n);

        // Re-running auto-detection does NOT re-propose an explicitly rejected pair
        const redetected = await detectTransfers(tx, {
          workspaceId: transferOwner.workspaceId,
          scopeId: tChecking.scopeId,
        });
        expect(redetected).toHaveLength(0);

        // Explicit manual re-pairing via pair() in reversed (inflow, outflow) order succeeds, canonicalizes left=outflow, and zeroes spending again
        await pair(tx, inIds[0]!, outIds[0]!);
        const repairedRow = await tx.client.query<{
          left_transaction_id: string;
          right_transaction_id: string;
          status: string;
        }>(
          `SELECT left_transaction_id, right_transaction_id, status
           FROM public.transfer_pairs
           WHERE status = 'confirmed'
             AND left_transaction_id = $1::uuid`,
          [outIds[0]!],
        );
        expect(repairedRow.rows).toHaveLength(1);
        expect(repairedRow.rows[0]!.right_transaction_id).toBe(inIds[0]);
        const afterRepair = await summarizeCashflow(tx);
        expect(afterRepair.spending).toBe(0n);
        expect(afterRepair.income).toBe(0n);

        // Ambiguous pair: -5000n on Checking with TWO +5000n inflows on Savings & Reserve within ±3d
        await reconcile(tx, tSavings.id, [
          {
            sourceId: "amb-in-1",
            booked: "2025-01-20",
            occurred: "2025-01-20",
            amount: { minor: 5000n, currency: "PLN" },
            payee: "Transfer",
            title: "Candidate A",
          },
        ]);
        await reconcile(tx, tReserve.id, [
          {
            sourceId: "amb-in-2",
            booked: "2025-01-21",
            occurred: "2025-01-20",
            amount: { minor: 5000n, currency: "PLN" },
            payee: "Transfer",
            title: "Candidate B",
          },
        ]);
        const ambOut = await reconcile(tx, tChecking.id, [
          {
            sourceId: "amb-out-1",
            booked: "2025-01-20",
            occurred: "2025-01-20",
            amount: { minor: -5000n, currency: "PLN" },
            payee: "Transfer",
            title: "Ambiguous outflow",
          },
        ]);

        const ambPairs = await tx.client.query<{
          id: string;
          status: string;
        }>(
          `SELECT id, status
           FROM public.transfer_pairs
           WHERE left_transaction_id = $1::uuid`,
          [ambOut[0]!],
        );
        expect(ambPairs.rows).toHaveLength(1);
        expect(ambPairs.rows[0]!.status).toBe("proposed");

        // Proposed pair does NOT reduce spending until explicitly approved
        const beforeConfirm = await summarizeCashflow(tx, {
          from: "2025-01-19",
          to: "2025-01-25",
        });
        expect(beforeConfirm.spending).toBe(5000n);

        // Explicitly approving the proposal via confirmTransferPair zeroes spending
        const confirmedAmb = await confirmTransferPair(tx, ambPairs.rows[0]!.id);
        expect(confirmedAmb.status).toBe("confirmed");
        const afterConfirm = await summarizeCashflow(tx, {
          from: "2025-01-19",
          to: "2025-01-25",
        });
        expect(afterConfirm.spending).toBe(0n);

        // 2-vs-2 ambiguous same-day transfers: NEITHER pair may auto-confirm
        const twoOut = await reconcile(tx, tChecking.id, [
          {
            sourceId: "amb2-out-1",
            booked: "2025-02-05",
            occurred: "2025-02-05",
            amount: { minor: -4000n, currency: "PLN" },
            payee: "Transfer",
            title: "Batch A",
          },
          {
            sourceId: "amb2-out-2",
            booked: "2025-02-05",
            occurred: "2025-02-05",
            amount: { minor: -4000n, currency: "PLN" },
            payee: "Transfer",
            title: "Batch A",
          },
        ]);
        await reconcile(tx, tSavings.id, [
          {
            sourceId: "amb2-in-1",
            booked: "2025-02-05",
            occurred: "2025-02-05",
            amount: { minor: 4000n, currency: "PLN" },
            payee: "Transfer",
            title: "Batch B",
          },
          {
            sourceId: "amb2-in-2",
            booked: "2025-02-05",
            occurred: "2025-02-05",
            amount: { minor: 4000n, currency: "PLN" },
            payee: "Transfer",
            title: "Batch B",
          },
        ]);
        const twoVsTwoPairs = await tx.client.query<{ status: string }>(
          `SELECT status
           FROM public.transfer_pairs
           WHERE left_transaction_id = ANY($1::uuid[])`,
          [twoOut],
        );
        expect(twoVsTwoPairs.rows).toHaveLength(2);
        expect(twoVsTwoPairs.rows.every((r) => r.status === "proposed")).toBe(
          true,
        );
      },
      { pool: appPool },
    );

    // Silence unused-var warning on vault by ensuring it exists
    expect(vault.id).toBeTruthy();
  });

  it("handles source_id conflicts, voided source_id conflicts, ambiguous date conflicts, conflict resolutions, import_rows lineage map, and concurrent advisory-lock serialization", async () => {
    const owner = await signUpUser("Conflict Owner");
    const ctx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };

    const acc = await createAccountViaApi(owner, {
      name: "Import Account",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
    });

    await withScope(
      ctx,
      async (tx) => {
        // Seed initial transaction with sourceId
        const seeded = await reconcile(tx, acc.id, [
          {
            sourceId: "bank-100",
            booked: "2025-01-03",
            occurred: "2025-01-03",
            amount: { minor: -1200n, currency: "PLN" },
            payee: "Bakery",
            title: "Bread",
          },
          {
            sourceId: "bank-void",
            booked: "2025-01-03",
            occurred: "2025-01-03",
            amount: { minor: -900n, currency: "PLN" },
            payee: "Kiosk",
            title: "Ticket",
          },
        ]);
        expect(seeded).toHaveLength(2);

        // Soft-void the second transaction
        await tx.client.query(
          `UPDATE public.transactions
           SET status = 'voided', voided_at = now(), revision = revision + 1
           WHERE id = $1::uuid`,
          [seeded[1]!],
        );

        // Seed two equidistant source_id-less coffees on Jan 10 and Jan 12
        const ambSeed = await reconcile(tx, acc.id, [
          {
            sourceId: null,
            booked: "2025-01-10",
            occurred: null,
            amount: { minor: -1500n, currency: "PLN" },
            payee: "Cafe",
            title: "Flat white",
          },
          {
            sourceId: null,
            booked: "2025-01-12",
            occurred: null,
            amount: { minor: -1500n, currency: "PLN" },
            payee: "Cafe",
            title: "Flat white",
          },
        ]);
        expect(ambSeed).toHaveLength(2);

        // Create an import_batches row to verify import_rows lineage map preservation
        const batchRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, format, parser_id, input_hash, status, row_count, expires_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, 'csv', 'test-csv', $5::text, 'preview', 0, now() + interval '1 hour'
           )
           RETURNING id`,
          [
            owner.workspaceId,
            acc.scopeId,
            owner.userId,
            acc.id,
            "a".repeat(64),
          ],
        );
        const batchId = batchRes.rows[0]!.id;

        const conflictRows: BankRow[] = [
          // Row 0: same sourceId "bank-100" but conflicting amount (-1500n vs -1200n)
          {
            sourceId: "bank-100",
            booked: "2025-01-03",
            occurred: "2025-01-03",
            amount: { minor: -1500n, currency: "PLN" },
            payee: "Bakery",
            title: "Bread",
          },
          // Row 1: matches voided sourceId "bank-void"
          {
            sourceId: "bank-void",
            booked: "2025-01-03",
            occurred: "2025-01-03",
            amount: { minor: -900n, currency: "PLN" },
            payee: "Kiosk",
            title: "Ticket",
          },
          // Row 2: equidistant (±1 day) between Jan 10 and Jan 12 -> AMBIGUOUS_DATE_MATCH
          {
            sourceId: null,
            booked: "2025-01-11",
            occurred: null,
            amount: { minor: -1500n, currency: "PLN" },
            payee: "Cafe",
            title: "Flat white",
          },
          // Row 3: brand-new clean row
          {
            sourceId: "bank-200",
            booked: "2025-01-15",
            occurred: "2025-01-15",
            amount: { minor: -2500n, currency: "PLN" },
            payee: "Bookshop",
            title: "Novel",
          },
        ];

        // Preview decision table without mutating transactions
        const preview = await previewReconcile(tx, acc.id, conflictRows, {
          batchId,
        });
        expect(preview.postedIds).toEqual([]);
        expect(preview.decisions.map((d) => d.decision)).toEqual([
          "conflict",
          "conflict",
          "conflict",
          "import",
        ]);
        expect(preview.decisions[0]!.reason).toBe("SOURCE_ID_PAYLOAD_CONFLICT");
        expect(preview.decisions[0]!.transactionId).toBe(seeded[0]);
        expect(preview.decisions[1]!.reason).toBe("VOIDED_SOURCE_ID_CONFLICT");
        expect(preview.decisions[1]!.transactionId).toBe(seeded[1]);
        expect(preview.decisions[2]!.reason).toBe("AMBIGUOUS_DATE_MATCH");
        expect([...preview.decisions[2]!.conflictCandidateIds].sort()).toEqual(
          [...ambSeed].sort(),
        );

        // Verify import_rows lineage persisted for preview
        const previewRowsDb = await tx.client.query<{
          row_index: number;
          decision: string;
          error_code: string | null;
          transaction_id: string | null;
        }>(
          `SELECT row_index, decision, error_code, transaction_id
           FROM public.import_rows
           WHERE batch_id = $1::uuid
           ORDER BY row_index ASC`,
          [batchId],
        );
        expect(previewRowsDb.rows).toHaveLength(4);
        expect(previewRowsDb.rows.map((r) => r.decision)).toEqual([
          "conflict",
          "conflict",
          "conflict",
          "import",
        ]);

        // Commit with resolutions: skip rows 0 & 1, import row 2 explicitly
        const committed = await reconcileDetailed(tx, acc.id, conflictRows, {
          batchId,
          resolutions: {
            0: "skip",
            1: "skip",
            2: "import",
          },
        });
        expect(committed.postedIds).toHaveLength(2);
        expect(committed.decisions.map((d) => d.decision)).toEqual([
          "skip",
          "skip",
          "import",
          "import",
        ]);

        // Original bank-100 row must remain untouched at -1200n!
        const origCheck = await tx.client.query<{ amount_minor: string }>(
          `SELECT amount_minor::text AS amount_minor
           FROM public.transactions
           WHERE id = $1::uuid`,
          [seeded[0]!],
        );
        expect(BigInt(origCheck.rows[0]!.amount_minor)).toBe(-1200n);

        // import_batches transitioned to committed and import_rows linked to posted transaction IDs
        const batchState = await tx.client.query<{
          status: string;
          row_count: number;
        }>(
          `SELECT status, row_count
           FROM public.import_batches
           WHERE id = $1::uuid`,
          [batchId],
        );
        expect(batchState.rows[0]!.status).toBe("committed");
        expect(batchState.rows[0]!.row_count).toBe(4);

        const committedRowsDb = await tx.client.query<{
          row_index: number;
          decision: string;
          transaction_id: string | null;
        }>(
          `SELECT row_index, decision, transaction_id
           FROM public.import_rows
           WHERE batch_id = $1::uuid
           ORDER BY row_index ASC`,
          [batchId],
        );
        expect(committedRowsDb.rows[2]!.transaction_id).toBe(
          committed.postedIds[0],
        );
        expect(committedRowsDb.rows[3]!.transaction_id).toBe(
          committed.postedIds[1],
        );
      },
      { pool: appPool },
    );

    // Concurrent reconcile() calls on same account serialize cleanly via pg_advisory_xact_lock
    const concAcc = await createAccountViaApi(owner, {
      name: "Concurrent Account",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
    });
    const pairOfCoffees: BankRow[] = [
      {
        sourceId: null,
        booked: "2025-02-01",
        occurred: "2025-02-01",
        amount: { minor: -1200n, currency: "PLN" },
        payee: "Roastery",
        title: "Cappuccino",
      },
      {
        sourceId: null,
        booked: "2025-02-01",
        occurred: "2025-02-01",
        amount: { minor: -1200n, currency: "PLN" },
        payee: "Roastery",
        title: "Cappuccino",
      },
    ];

    const [runA, runB] = await Promise.all([
      withScope(
        ctx,
        async (tx) => {
          const ids = await reconcile(tx, concAcc.id, pairOfCoffees);
          // Verify advisory lock is held inside tx
          const lockRes = await tx.client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM pg_catalog.pg_locks
             WHERE pid = pg_catalog.pg_backend_pid()
               AND locktype = 'advisory'
               AND granted = true`,
          );
          expect(Number(lockRes.rows[0]!.cnt)).toBeGreaterThanOrEqual(1);
          return ids;
        },
        { pool: appPool },
      ),
      withScope(
        ctx,
        (tx) => reconcile(tx, concAcc.id, pairOfCoffees),
        { pool: appPool },
      ),
    ]);

    expect(runA.length + runB.length).toBe(2);
    expect([runA.length, runB.length].sort((a, b) => a - b)).toEqual([0, 2]);
  });

  it("keeps FX cross-currency and fee-bearing transfers as proposed for approval, skips archived accounts, and strictly isolates scopes without leaking cross-scope transactions", async () => {
    const alice = await signUpUser("Alice Transfers");
    const bob = await signUpUser("Bob Member");

    // Add Bob as member of Alice's workspace
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'member', 'active')`,
      [alice.workspaceId, bob.userId],
    );

    const aliceCtx = {
      workspace_id: alice.workspaceId,
      user_id: alice.userId,
      role: "owner" as const,
    };
    const bobCtx = {
      workspace_id: alice.workspaceId,
      user_id: bob.userId,
      role: "member" as const,
    };

    const sharedPlnA = await createAccountViaApi(alice, {
      name: "Shared PLN A",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
    });
    const sharedPlnB = await createAccountViaApi(alice, {
      name: "Shared PLN B",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
    });
    const sharedUsd = await createAccountViaApi(alice, {
      name: "Shared USD",
      kind: "checking",
      currency: "USD",
      visibility: "shared",
    });
    const archivedAcc = await createAccountViaApi(alice, {
      name: "Archived Savings",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
    });
    const alicePrivateAcc = await createAccountViaApi(alice, {
      name: "Alice Private",
      kind: "checking",
      currency: "PLN",
      visibility: "private",
    });
    const bobPrivateAcc = await createAccountViaApi(
      bob,
      {
        name: "Bob Private",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
      },
      { "x-workspace-id": alice.workspaceId },
    );

    const usdQuote: Quote = {
      instrument: "USD/PLN",
      currency: "PLN",
      value: { n: 41512n, d: 10000n },
      at: "2025-01-03T12:00:00.000Z",
      source: "nbp:a",
      basis: "fixing",
    };
    const plnIdentityQuote: Quote = {
      instrument: "PLN/PLN",
      currency: "PLN",
      value: { n: 1n, d: 1n },
      at: "2025-01-03T00:00:00.000Z",
      source: "identity",
      basis: "fixing",
    };

    let bobPrivateTxId = "";
    await withScope(
      bobCtx,
      async (tx) => {
        const ids = await reconcile(tx, bobPrivateAcc.id, [
          {
            sourceId: "bob-priv-in-1",
            booked: "2025-03-01",
            occurred: "2025-03-01",
            amount: { minor: 7000n, currency: "PLN" },
            payee: "Secret",
            title: "Private inflow",
          },
        ]);
        bobPrivateTxId = ids[0]!;
      },
      { pool: appPool },
    );

    await withScope(
      aliceCtx,
      async (tx) => {
        // 1. Fee-bearing same-currency transfer (-5050n vs +5000n, fee 50n) -> MUST stay proposed
        const feeOut = await reconcile(tx, sharedPlnA.id, [
          {
            sourceId: "fee-out-1",
            booked: "2025-01-05",
            occurred: "2025-01-05",
            amount: { minor: -5050n, currency: "PLN" },
            payee: "Wire",
            title: "Express transfer",
          },
        ]);
        const feeIn = await reconcile(tx, sharedPlnB.id, [
          {
            sourceId: "fee-in-1",
            booked: "2025-01-05",
            occurred: "2025-01-05",
            amount: { minor: 5000n, currency: "PLN" },
            payee: "Wire",
            title: "Express transfer",
          },
        ]);
        const feePairRes = await tx.client.query<{
          id: string;
          status: string;
          fee_minor: string | null;
        }>(
          `SELECT id, status, fee_minor::text AS fee_minor
           FROM public.transfer_pairs
           WHERE left_transaction_id = $1::uuid
             AND right_transaction_id = $2::uuid`,
          [feeOut[0]!, feeIn[0]!],
        );
        expect(feePairRes.rows).toHaveLength(1);
        expect(feePairRes.rows[0]!.status).toBe("proposed");
        expect(BigInt(feePairRes.rows[0]!.fee_minor!)).toBe(50n);

        // Before confirmation: full outflow counts as spending
        const feeBefore = await summarizeCashflow(tx, {
          from: "2025-01-05",
          to: "2025-01-05",
        });
        expect(feeBefore.spending).toBe(5050n);
        expect(feeBefore.income).toBe(5000n);

        // After confirmation: only the 50n fee counts as spending, income = 0n
        await confirmTransferPair(tx, feePairRes.rows[0]!.id);
        const feeAfter = await summarizeCashflow(tx, {
          from: "2025-01-05",
          to: "2025-01-05",
        });
        expect(feeAfter.spending).toBe(50n);
        expect(feeAfter.transferFees).toBe(50n);
        expect(feeAfter.income).toBe(0n);

        // Per-account cashflow must attribute transferFees strictly to the debit (left) account so summing accounts never double-counts
        const feeAfterLeft = await summarizeCashflow(tx, {
          accountId: sharedPlnA.id,
          from: "2025-01-05",
          to: "2025-01-05",
        });
        const feeAfterRight = await summarizeCashflow(tx, {
          accountId: sharedPlnB.id,
          from: "2025-01-05",
          to: "2025-01-05",
        });
        expect(feeAfterLeft.transferFees).toBe(50n);
        expect(feeAfterRight.transferFees).toBe(0n);
        expect(feeAfterLeft.transferFees + feeAfterRight.transferFees).toBe(
          feeAfter.transferFees,
        );

        // After unpairing: restores 5050n spending and 5000n income
        await unpairTransfer(tx, feePairRes.rows[0]!.id);
        const feeRestored = await summarizeCashflow(tx, {
          from: "2025-01-05",
          to: "2025-01-05",
        });
        expect(feeRestored.spending).toBe(5050n);
        expect(feeRestored.income).toBe(5000n);

        // 2. FX cross-currency transfer (-41512n PLN vs +10000n USD @ 4.1512) -> MUST stay proposed
        const fxOut = await reconcile(tx, sharedPlnA.id, [
          {
            sourceId: "fx-out-1",
            booked: "2025-01-12",
            occurred: "2025-01-12",
            amount: { minor: -41512n, currency: "PLN" },
            payee: "FX Exchange",
            title: "Buy 100 USD",
          },
        ]);
        const fxIn = await reconcile(
          tx,
          sharedUsd.id,
          [
            {
              sourceId: "fx-in-1",
              booked: "2025-01-12",
              occurred: "2025-01-12",
              amount: { minor: 10000n, currency: "USD" },
              payee: "FX Exchange",
              title: "USD credit",
            },
          ],
          { quote: usdQuote },
        );
        const fxPairRes = await tx.client.query<{
          id: string;
          status: string;
        }>(
          `SELECT id, status
           FROM public.transfer_pairs
           WHERE left_transaction_id = $1::uuid
             AND right_transaction_id = $2::uuid`,
          [fxOut[0]!, fxIn[0]!],
        );
        expect(fxPairRes.rows).toHaveLength(1);
        expect(fxPairRes.rows[0]!.status).toBe("proposed");

        await confirmTransferPair(tx, fxPairRes.rows[0]!.id);
        const fxAfterConfirm = await summarizeCashflow(tx, {
          from: "2025-01-12",
          to: "2025-01-12",
        });
        expect(fxAfterConfirm.spending).toBe(0n);

        // 3. Archived account must NOT auto-pair
        const histInId = await post(
          tx,
          archivedAcc.id,
          {
            sourceId: "arch-in-1",
            booked: "2025-02-10",
            occurred: "2025-02-10",
            amount: { minor: 3333n, currency: "PLN" },
            payee: "Old Savings",
            title: "Old deposit",
          },
          plnIdentityQuote,
        );
        await tx.client.query(
          `UPDATE public.accounts SET archived_at = now() WHERE id = $1::uuid`,
          [archivedAcc.id],
        );
        const archOut = await reconcile(tx, sharedPlnA.id, [
          {
            sourceId: "arch-out-1",
            booked: "2025-02-10",
            occurred: "2025-02-10",
            amount: { minor: -3333n, currency: "PLN" },
            payee: "Old Savings",
            title: "Match attempt",
          },
        ]);
        const archPairCheck = await tx.client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM public.transfer_pairs
           WHERE left_transaction_id = $1::uuid OR right_transaction_id = $2::uuid`,
          [archOut[0]!, histInId],
        );
        expect(Number(archPairCheck.rows[0]!.cnt)).toBe(0);

        // 4. Cross-scope isolation: Alice shared (-7000n) vs Alice private (+7000n) AND Bob private (+7000n)
        const aliceSharedOut = await reconcile(tx, sharedPlnA.id, [
          {
            sourceId: "cross-shared-out",
            booked: "2025-03-01",
            occurred: "2025-03-01",
            amount: { minor: -7000n, currency: "PLN" },
            payee: "Cross",
            title: "Cross scope test",
          },
        ]);
        const alicePrivateIn = await reconcile(tx, alicePrivateAcc.id, [
          {
            sourceId: "cross-priv-in",
            booked: "2025-03-01",
            occurred: "2025-03-01",
            amount: { minor: 7000n, currency: "PLN" },
            payee: "Cross",
            title: "Cross scope test",
          },
        ]);

        // Zero auto-paired or proposed pairs across scopes
        const crossPairCheck = await tx.client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM public.transfer_pairs
           WHERE left_transaction_id = $1::uuid OR right_transaction_id = $2::uuid`,
          [aliceSharedOut[0]!, alicePrivateIn[0]!],
        );
        expect(Number(crossPairCheck.rows[0]!.cnt)).toBe(0);

        // Explicit pair() across Alice's own shared vs private scope -> 404 NotFoundError
        await expect(
          pair(tx, aliceSharedOut[0]!, alicePrivateIn[0]!),
        ).rejects.toBeInstanceOf(NotFoundError);

        // Explicit pair() against Bob's private transaction -> 404 NotFoundError (identical to random UUID!)
        let errBob: unknown;
        let errRandom: unknown;
        try {
          await pair(tx, aliceSharedOut[0]!, bobPrivateTxId);
        } catch (err) {
          errBob = err;
        }
        try {
          await pair(tx, aliceSharedOut[0]!, crypto.randomUUID());
        } catch (err) {
          errRandom = err;
        }
        expect(errBob).toBeInstanceOf(NotFoundError);
        expect(errRandom).toBeInstanceOf(NotFoundError);
        expect((errBob as NotFoundError).code).toBe(
          (errRandom as NotFoundError).code,
        );
        expect((errBob as NotFoundError).message).toBe(
          (errRandom as NotFoundError).message,
        );

        // Same-account pairing rejected with ValidationError
        const sameAccIn = await reconcile(tx, sharedPlnA.id, [
          {
            sourceId: "same-acc-in",
            booked: "2025-04-01",
            occurred: "2025-04-01",
            amount: { minor: 1000n, currency: "PLN" },
            payee: "Refund",
            title: "Refund",
          },
        ]);
        const sameAccOut = await reconcile(tx, sharedPlnA.id, [
          {
            sourceId: "same-acc-out",
            booked: "2025-04-01",
            occurred: "2025-04-01",
            amount: { minor: -1000n, currency: "PLN" },
            payee: "Shop",
            title: "Purchase",
          },
        ]);
        await expect(
          pair(tx, sameAccOut[0]!, sameAccIn[0]!),
        ).rejects.toBeInstanceOf(ValidationError);

        // Reconciling foreign currency without pre-fetched quote rejects cleanly (no silent 1:1!)
        await expect(
          reconcile(tx, sharedUsd.id, [
            {
              sourceId: "no-fx-usd",
              booked: "2025-04-02",
              occurred: "2025-04-02",
              amount: { minor: -500n, currency: "USD" },
              payee: "Vendor",
              title: "No FX",
            },
          ]),
        ).rejects.toBeInstanceOf(ConflictError);
      },
      { pool: appPool },
    );
  });

  it("exposes /api/v1 reconcile & transfer endpoints with Idempotency-Key, out-of-tx FX prepare, RBAC viewer 403, optimistic revision 409, and zero cross-scope leakage", async () => {
    const owner = await signUpUser("API Reconcile Owner");
    const viewer = await signUpUser("API Reconcile Viewer");
    const member = await signUpUser("API Reconcile Member");

    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'viewer', 'active'),
              ($1::uuid, $3::uuid, 'member', 'active')`,
      [owner.workspaceId, viewer.userId, member.userId],
    );

    const accA = await createAccountViaApi(owner, {
      name: "API Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
    });
    const accB = await createAccountViaApi(owner, {
      name: "API Savings",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
    });
    const usdAcc = await createAccountViaApi(owner, {
      name: "API USD",
      kind: "checking",
      currency: "USD",
      visibility: "shared",
    });
    const memberPrivateAcc = await createAccountViaApi(
      member,
      {
        name: "Member Private",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
      },
      { "x-workspace-id": owner.workspaceId },
    );

    // 1. POST /api/v1/reconcile/preview (read-only dry run)
    const previewRes = await apiPost(owner, "/api/v1/reconcile/preview", {
      accountId: accA.id,
      rows: [
        {
          sourceId: null,
          bookedOn: "2025-01-03",
          occurredOn: "2025-01-03",
          amountMinor: "-1200",
          currency: "PLN",
          payee: "Cafe",
          title: "Espresso",
        },
        {
          sourceId: null,
          bookedOn: "2025-01-03",
          occurredOn: "2025-01-03",
          amountMinor: "-1200",
          currency: "PLN",
          payee: "Cafe",
          title: "Espresso",
        },
      ],
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as {
      postedIds: string[];
      decisions: Array<{ decision: string; fingerprint: string }>;
    };
    expect(previewBody.postedIds).toEqual([]);
    expect(previewBody.decisions.map((d) => d.decision)).toEqual([
      "import",
      "import",
    ]);

    // 2. POST /api/v1/reconcile with Idempotency-Key + replay
    const idemKey = `rec-idem-${crypto.randomUUID()}`;
    const reconcilePayload = {
      accountId: accA.id,
      rows: [
        {
          sourceId: "api-out-5000",
          bookedOn: "2025-01-03",
          occurredOn: "2025-01-03",
          amountMinor: "-5000",
          currency: "PLN",
          payee: "Own Savings",
          title: "API transfer",
        },
      ],
    };
    const rec1 = await apiPost(
      owner,
      "/api/v1/reconcile",
      reconcilePayload,
      idemKey,
    );
    expect(rec1.statusCode).toBe(200);
    const rec1Body = rec1.json() as { postedIds: string[] };
    expect(rec1Body.postedIds).toHaveLength(1);

    const rec2 = await apiPost(
      owner,
      "/api/v1/reconcile",
      reconcilePayload,
      idemKey,
    );
    expect(rec2.statusCode).toBe(200);
    expect(rec2.headers["idempotency-replayed"]).toBe("true");
    expect((rec2.json() as { postedIds: string[] }).postedIds).toEqual(
      rec1Body.postedIds,
    );

    // 3. Reconcile foreign-currency USD account: verify external FX runs strictly OUTSIDE DB tx/advisory lock!
    nbpFetchCount = 0;
    let sawAdvisoryLockDuringFx = false;
    onNbpFetchProbe = async () => {
      const lockCheck = await adminPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM pg_catalog.pg_locks
         WHERE locktype = 'advisory'
           AND granted = true`,
      );
      if (Number(lockCheck.rows[0]!.cnt) > 0) {
        sawAdvisoryLockDuringFx = true;
      }
    };

    try {
      const usdRec = await apiPost(owner, "/api/v1/reconcile", {
        accountId: usdAcc.id,
        rows: [
          {
            sourceId: "api-usd-1",
            bookedOn: "2025-01-03",
            occurredOn: "2025-01-03",
            amountMinor: "-1000",
            currency: "USD",
            payee: "Cloud",
            title: "Hosting",
          },
        ],
      });
      expect(usdRec.statusCode).toBe(200);
      expect(nbpFetchCount).toBeGreaterThanOrEqual(1);
      expect(sawAdvisoryLockDuringFx).toBe(false);
    } finally {
      onNbpFetchProbe = null;
    }

    // 4. Reconcile counterpart on accB (+5000n) -> auto-confirmed transfer visible via GET /api/v1/transfers
    const recB = await apiPost(owner, "/api/v1/reconcile", {
      accountId: accB.id,
      rows: [
        {
          sourceId: "api-in-5000",
          bookedOn: "2025-01-04",
          occurredOn: "2025-01-03",
          amountMinor: "5000",
          currency: "PLN",
          payee: "Own Checking",
          title: "API transfer",
        },
      ],
    });
    expect(recB.statusCode).toBe(200);
    const recBBody = recB.json() as {
      postedIds: string[];
      transferPairs: Array<{ id: string; status: string; revision: string }>;
    };
    expect(recBBody.transferPairs).toHaveLength(1);
    expect(recBBody.transferPairs[0]!.status).toBe("confirmed");

    const listTransfersRes = await app.inject({
      method: "GET",
      url: "/api/v1/transfers?status=confirmed",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(listTransfersRes.statusCode).toBe(200);
    const transfersList = (
      listTransfersRes.json() as {
        transfers: Array<{ id: string; status: string; revision: string }>;
      }
    ).transfers;
    expect(transfersList).toHaveLength(1);
    const pairId = transfersList[0]!.id;

    // 5. Unpair via POST /api/v1/transfers/:id/unpair with stale revision -> 409, valid revision -> 200 rejected
    const staleUnpair = await apiPost(
      owner,
      `/api/v1/transfers/${pairId}/unpair`,
      { revision: "999" },
    );
    expect(staleUnpair.statusCode).toBe(409);

    const okUnpair = await apiPost(
      owner,
      `/api/v1/transfers/${pairId}/unpair`,
      { revision: transfersList[0]!.revision },
    );
    expect(okUnpair.statusCode).toBe(200);
    expect(
      (okUnpair.json() as { transfer: { status: string } }).transfer.status,
    ).toBe("rejected");

    // 6. Explicit manual pair via POST /api/v1/transfers/pair
    const manualPair = await apiPost(owner, "/api/v1/transfers/pair", {
      leftTransactionId: rec1Body.postedIds[0]!,
      rightTransactionId: recBBody.postedIds[0]!,
    });
    expect(manualPair.statusCode).toBe(201);
    expect(
      (manualPair.json() as { transfer: { status: string } }).transfer.status,
    ).toBe("confirmed");

    // 6b. Fee-bearing transfer proposed via API reconcile -> confirm via POST /api/v1/transfers/:id/confirm
    await apiPost(owner, "/api/v1/reconcile", {
      accountId: accA.id,
      rows: [
        {
          sourceId: "api-fee-out",
          bookedOn: "2025-01-20",
          occurredOn: "2025-01-20",
          amountMinor: "-6050",
          currency: "PLN",
          payee: "Wire",
          title: "Fee transfer",
        },
      ],
    });
    const feeInRec = await apiPost(owner, "/api/v1/reconcile", {
      accountId: accB.id,
      rows: [
        {
          sourceId: "api-fee-in",
          bookedOn: "2025-01-20",
          occurredOn: "2025-01-20",
          amountMinor: "6000",
          currency: "PLN",
          payee: "Wire",
          title: "Fee transfer",
        },
      ],
    });
    expect(feeInRec.statusCode).toBe(200);
    const feeProposed = (
      feeInRec.json() as {
        transferPairs: Array<{
          id: string;
          status: string;
          feeMinor: string | null;
          revision: string;
        }>;
      }
    ).transferPairs;
    expect(feeProposed).toHaveLength(1);
    expect(feeProposed[0]!.status).toBe("proposed");
    expect(feeProposed[0]!.feeMinor).toBe("50");

    const staleConfirm = await apiPost(
      owner,
      `/api/v1/transfers/${feeProposed[0]!.id}/confirm`,
      { revision: "999" },
    );
    expect(staleConfirm.statusCode).toBe(409);

    const okConfirm = await apiPost(
      owner,
      `/api/v1/transfers/${feeProposed[0]!.id}/confirm`,
      { revision: feeProposed[0]!.revision, feeMinor: "50" },
    );
    expect(okConfirm.statusCode).toBe(200);
    expect(
      (okConfirm.json() as { transfer: { status: string; feeMinor: string | null } })
        .transfer,
    ).toMatchObject({ status: "confirmed", feeMinor: "50" });

    // 7. Cross-scope API probe: member posts private tx, owner tries to pair -> 404 NOT_FOUND
    const memberPrivRec = await apiPost(
      member,
      "/api/v1/reconcile",
      {
        accountId: memberPrivateAcc.id,
        rows: [
          {
            sourceId: "member-priv-tx",
            bookedOn: "2025-01-03",
            occurredOn: "2025-01-03",
            amountMinor: "5000",
            currency: "PLN",
            payee: "Private",
            title: "Secret",
          },
        ],
      },
      `mpriv-${crypto.randomUUID()}`,
      { "x-workspace-id": owner.workspaceId },
    );
    expect(memberPrivRec.statusCode).toBe(200);
    const memberPrivTxId = (memberPrivRec.json() as { postedIds: string[] })
      .postedIds[0]!;

    const crossPairAttempt = await apiPost(owner, "/api/v1/transfers/pair", {
      leftTransactionId: rec1Body.postedIds[0]!,
      rightTransactionId: memberPrivTxId,
    });
    expect(crossPairAttempt.statusCode).toBe(404);
    expect((crossPairAttempt.json() as { code: string }).code).toBe("NOT_FOUND");

    // 8. Viewer RBAC: GET /api/v1/transfers -> 200, writes -> 403 FORBIDDEN
    const viewerList = await app.inject({
      method: "GET",
      url: "/api/v1/transfers",
      headers: {
        cookie: toCookieHeader(viewer.jar),
        "x-workspace-id": owner.workspaceId,
      },
    });
    expect(viewerList.statusCode).toBe(200);

    const viewerReconcile = await apiPost(
      viewer,
      "/api/v1/reconcile",
      reconcilePayload,
      `vrec-${crypto.randomUUID()}`,
      { "x-workspace-id": owner.workspaceId },
    );
    expect(viewerReconcile.statusCode).toBe(403);

    const viewerPair = await apiPost(
      viewer,
      "/api/v1/transfers/pair",
      {
        leftTransactionId: rec1Body.postedIds[0]!,
        rightTransactionId: recBBody.postedIds[0]!,
      },
      `vpair-${crypto.randomUUID()}`,
      { "x-workspace-id": owner.workspaceId },
    );
    expect(viewerPair.statusCode).toBe(403);
  });

  it("Fix Round 1 regressions: enforces import_batches status/trimming, converts foreign same-currency transfer fees to workspace base currency, guards source_id overrides/batch duplicates, keeps sequential 2-vs-2 transfers proposed, prevents lock-inversion deadlocks, and handles sliding-window date boundaries", async () => {
    const owner = await signUpUser("FixRound1 Owner");
    const ctx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };

    const plnA = await createAccountViaApi(owner, {
      name: "FR1 PLN A",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
    });
    const plnB = await createAccountViaApi(owner, {
      name: "FR1 PLN B",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
    });
    const usdA = await createAccountViaApi(owner, {
      name: "FR1 USD A",
      kind: "checking",
      currency: "USD",
      visibility: "shared",
    });
    const usdB = await createAccountViaApi(owner, {
      name: "FR1 USD B",
      kind: "savings",
      currency: "USD",
      visibility: "shared",
    });

    const usdQuote: Quote = {
      instrument: "USD/PLN",
      currency: "PLN",
      value: { n: 41512n, d: 10000n },
      at: "2025-01-03T12:00:00.000Z",
      source: "nbp:a",
      basis: "fixing",
    };

    // --- 1. Import batch lifecycle immutability + stale import_rows trimming + empty batch ---
    await withScope(
      ctx,
      async (tx) => {
        const makeBatch = async (
          status: "preview" | "committed" | "expired" | "failed",
        ): Promise<string> => {
          const res = await tx.client.query<{ id: string }>(
            `INSERT INTO public.import_batches (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, format, parser_id, input_hash, status, row_count, expires_at
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, 'csv', 'test-csv', $5::text, $6::text, 0, now() + interval '1 hour'
             )
             RETURNING id`,
            [
              owner.workspaceId,
              plnA.scopeId,
              owner.userId,
              plnA.id,
              "b".repeat(64),
              status,
            ],
          );
          return res.rows[0]!.id;
        };

        const previewBatchId = await makeBatch("preview");
        const expiredBatchId = await makeBatch("expired");
        const failedBatchId = await makeBatch("failed");

        const threeRows: BankRow[] = [0, 1, 2].map((idx) => ({
          sourceId: `trim-row-${idx}`,
          booked: "2025-01-05",
          occurred: "2025-01-05",
          amount: { minor: -100n * BigInt(idx + 1), currency: "PLN" },
          payee: "Trim Shop",
          title: `Item ${idx}`,
        }));

        // Preview 3 rows -> 3 import_rows
        await previewReconcile(tx, plnA.id, threeRows, {
          batchId: previewBatchId,
        });
        const countAfter3 = await tx.client.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM public.import_rows WHERE batch_id = $1::uuid",
          [previewBatchId],
        );
        expect(Number(countAfter3.rows[0]!.cnt)).toBe(3);

        // Re-preview with only 1 row -> orphaned row_index >= 1 trimmed!
        await previewReconcile(tx, plnA.id, threeRows.slice(0, 1), {
          batchId: previewBatchId,
        });
        const rowsAfter1 = await tx.client.query<{ row_index: number }>(
          "SELECT row_index FROM public.import_rows WHERE batch_id = $1::uuid ORDER BY row_index ASC",
          [previewBatchId],
        );
        expect(rowsAfter1.rows.map((r) => r.row_index)).toEqual([0]);

        // Re-preview with empty [] -> trims all stale rows and updates row_count = 0
        await previewReconcile(tx, plnA.id, [], { batchId: previewBatchId });
        const rowsAfter0 = await tx.client.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM public.import_rows WHERE batch_id = $1::uuid",
          [previewBatchId],
        );
        expect(Number(rowsAfter0.rows[0]!.cnt)).toBe(0);

        // Commit empty batch -> transitions to 'committed'
        await reconcileDetailed(tx, plnA.id, [], { batchId: previewBatchId });
        const committedState = await tx.client.query<{
          status: string;
          row_count: number;
        }>(
          "SELECT status, row_count FROM public.import_batches WHERE id = $1::uuid",
          [previewBatchId],
        );
        expect(committedState.rows[0]).toEqual({
          status: "committed",
          row_count: 0,
        });

        // Subsequent preview or commit on committed/expired/failed batches MUST reject with ConflictError
        await expect(
          previewReconcile(tx, plnA.id, threeRows.slice(0, 1), {
            batchId: previewBatchId,
          }),
        ).rejects.toMatchObject({ code: "IMPORT_BATCH_COMMITTED" });
        await expect(
          reconcileDetailed(tx, plnA.id, threeRows.slice(0, 1), {
            batchId: previewBatchId,
          }),
        ).rejects.toMatchObject({ code: "IMPORT_BATCH_COMMITTED" });
        await expect(
          previewReconcile(tx, plnA.id, threeRows.slice(0, 1), {
            batchId: expiredBatchId,
          }),
        ).rejects.toMatchObject({ code: "IMPORT_BATCH_EXPIRED" });
        await expect(
          reconcileDetailed(tx, plnA.id, threeRows.slice(0, 1), {
            batchId: failedBatchId,
          }),
        ).rejects.toMatchObject({ code: "IMPORT_BATCH_FAILED" });
        await expect(
          previewReconcile(tx, plnA.id, threeRows.slice(0, 1), {
            batchId: failedBatchId,
          }),
        ).rejects.toMatchObject({ code: "IMPORT_BATCH_FAILED" });
      },
      { pool: appPool },
    );

    // --- 2. Foreign same-currency transfer fee converted to workspace base currency (PLN) ---
    await withScope(
      ctx,
      async (tx) => {
        // USD -> USD transfer in PLN workspace: -$105.00 (-10500n) -> +$100.00 (+10000n) at 4.1512
        // $5.00 (500n USD) fee = roundRatio(500 * 5189, 1250) = 2076n PLN grosze!
        const usdOut = await reconcile(
          tx,
          usdA.id,
          [
            {
              sourceId: "usd-fee-out",
              booked: "2025-01-03",
              occurred: "2025-01-03",
              amount: { minor: -10500n, currency: "USD" },
              payee: "USD Wire",
              title: "USD transfer with $5 fee",
            },
          ],
          { quote: usdQuote },
        );
        const usdIn = await reconcile(
          tx,
          usdB.id,
          [
            {
              sourceId: "usd-fee-in",
              booked: "2025-01-03",
              occurred: "2025-01-03",
              amount: { minor: 10000n, currency: "USD" },
              payee: "USD Wire",
              title: "USD credit",
            },
          ],
          { quote: usdQuote },
        );

        const proposedUsd = await tx.client.query<{
          id: string;
          status: string;
          fee_minor: string | null;
        }>(
          `SELECT id, status, fee_minor::text AS fee_minor
           FROM public.transfer_pairs
           WHERE left_transaction_id = $1::uuid
             AND right_transaction_id = $2::uuid`,
          [usdOut[0]!, usdIn[0]!],
        );
        expect(proposedUsd.rows).toHaveLength(1);
        expect(proposedUsd.rows[0]!.status).toBe("proposed");
        expect(BigInt(proposedUsd.rows[0]!.fee_minor!)).toBe(2076n);

        // Confirm and verify cashflow uses base currency fee (2076n PLN, NOT 500n USD!)
        await confirmTransferPair(tx, proposedUsd.rows[0]!.id);
        const cfConfirmed = await summarizeCashflow(tx, {
          from: "2025-01-03",
          to: "2025-01-03",
        });
        expect(cfConfirmed.spending).toBe(2076n);
        expect(cfConfirmed.transferFees).toBe(2076n);
        expect(cfConfirmed.income).toBe(0n);
        expect(cfConfirmed.net).toBe(-2076n);

        // Unpair and re-pair via pairDetailed without explicit feeMinor -> still infers 2076n PLN!
        await unpairTransfer(tx, proposedUsd.rows[0]!.id);
        const cfUnpaired = await summarizeCashflow(tx, {
          from: "2025-01-03",
          to: "2025-01-03",
        });
        expect(cfUnpaired.spending).toBe(43588n);
        expect(cfUnpaired.income).toBe(41512n);
        expect(cfUnpaired.net).toBe(-2076n);

        const manuallyPaired = await pairDetailed(tx, usdOut[0]!, usdIn[0]!);
        expect(manuallyPaired.feeMinor).toBe(2076n);

        // Foreign same-currency transfer missing frozen fx_snapshot_id fails closed with MISSING_BASE_FX
        const rawOut = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, '2025-04-10', -10500, 'USD', 'Legacy', 'No FX out'
           )
           RETURNING id`,
          [owner.workspaceId, usdA.scopeId, owner.userId, usdA.id],
        );
        const rawIn = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, '2025-04-10', 10000, 'USD', 'Legacy', 'No FX in'
           )
           RETURNING id`,
          [owner.workspaceId, usdB.scopeId, owner.userId, usdB.id],
        );
        // detectTransfers skips proposing a corrupted raw USD fee
        const noFxDetected = await detectTransfers(
          tx,
          { workspaceId: owner.workspaceId, scopeId: usdA.scopeId },
          { seedTransactionIds: [rawOut.rows[0]!.id, rawIn.rows[0]!.id] },
        );
        expect(noFxDetected).toHaveLength(0);
        // pairDetailed without explicit feeMinor rejects with MISSING_BASE_FX
        await expect(
          pairDetailed(tx, rawOut.rows[0]!.id, rawIn.rows[0]!.id),
        ).rejects.toMatchObject({ code: "MISSING_BASE_FX" });
      },
      { pool: appPool },
    );

    // --- 4. Sequential 2-vs-2 ambiguous transfer arrival MUST NOT auto-confirm the second pair ---
    await withScope(
      ctx,
      async (tx) => {
        await reconcile(tx, plnB.id, [
          {
            sourceId: "seq2-in-1",
            booked: "2025-03-10",
            occurred: "2025-03-10",
            amount: { minor: 5000n, currency: "PLN" },
            payee: "Transfer",
            title: "In 1",
          },
          {
            sourceId: "seq2-in-2",
            booked: "2025-03-10",
            occurred: "2025-03-10",
            amount: { minor: 5000n, currency: "PLN" },
            payee: "Transfer",
            title: "In 2",
          },
        ]);

        // First outflow arrives -> ambiguous against I1, I2 -> proposed (O1, I1)
        const firstOut = await reconcile(tx, plnA.id, [
          {
            sourceId: "seq2-out-1",
            booked: "2025-03-10",
            occurred: "2025-03-10",
            amount: { minor: -5000n, currency: "PLN" },
            payee: "Transfer",
            title: "Out 1",
          },
        ]);
        // Second outflow arrives in a SEPARATE reconcile call within ±3d -> MUST ALSO stay proposed!
        const secondOut = await reconcile(tx, plnA.id, [
          {
            sourceId: "seq2-out-2",
            booked: "2025-03-11",
            occurred: "2025-03-11",
            amount: { minor: -5000n, currency: "PLN" },
            payee: "Transfer",
            title: "Out 2",
          },
        ]);

        const seqPairs = await tx.client.query<{
          left_transaction_id: string;
          status: string;
        }>(
          `SELECT left_transaction_id, status
           FROM public.transfer_pairs
           WHERE left_transaction_id = ANY($1::uuid[])
           ORDER BY created_at ASC`,
          [[firstOut[0]!, secondOut[0]!]],
        );
        expect(seqPairs.rows).toHaveLength(2);
        expect(seqPairs.rows.map((r) => r.status)).toEqual([
          "proposed",
          "proposed",
        ]);
      },
      { pool: appPool },
    );

    // --- 5. Complete source_id override guard & within-batch duplicate conflict/skip handling ---
    await withScope(
      ctx,
      async (tx) => {
        const seeded = await reconcile(tx, plnA.id, [
          {
            sourceId: "guard-existing-1",
            booked: "2025-05-01",
            occurred: "2025-05-01",
            amount: { minor: -1200n, currency: "PLN" },
            payee: "Cafe",
            title: "Coffee",
          },
        ]);
        expect(seeded).toHaveLength(1);

        // 5a. Overriding SOURCE_ID_MATCH to "import" fails closed in BOTH preview and commit
        const matchRow: BankRow = {
          sourceId: "guard-existing-1",
          booked: "2025-05-01",
          occurred: "2025-05-01",
          amount: { minor: -1200n, currency: "PLN" },
          payee: "Cafe",
          title: "Coffee",
        };
        await expect(
          previewReconcile(tx, plnA.id, [matchRow], {
            resolutions: { 0: "import" },
          }),
        ).rejects.toMatchObject({ code: "UNRESOLVABLE_SOURCE_ID_CONFLICT" });
        await expect(
          reconcileDetailed(tx, plnA.id, [matchRow], {
            resolutions: { 0: "import" },
          }),
        ).rejects.toMatchObject({ code: "UNRESOLVABLE_SOURCE_ID_CONFLICT" });

        // 5b. Overriding BATCH_SOURCE_ID_DUPLICATE to "import" fails closed while primary is non-skipped
        const dupBatch: BankRow[] = [
          {
            sourceId: "batch-dup-1",
            booked: "2025-05-02",
            occurred: "2025-05-02",
            amount: { minor: -800n, currency: "PLN" },
            payee: "Shop",
            title: "Snack",
          },
          {
            sourceId: "batch-dup-1",
            booked: "2025-05-02",
            occurred: "2025-05-02",
            amount: { minor: -800n, currency: "PLN" },
            payee: "Shop",
            title: "Snack",
          },
        ];
        await expect(
          previewReconcile(tx, plnA.id, dupBatch, {
            resolutions: { 1: "import" },
          }),
        ).rejects.toMatchObject({ code: "UNRESOLVABLE_SOURCE_ID_CONFLICT" });

        // 5c. Repeating a conflicting source_id row in same batch marks BOTH as conflict (never duplicate!)
        const repeatedConflictRow: BankRow = {
          sourceId: "guard-existing-1",
          booked: "2025-05-01",
          occurred: "2025-05-01",
          amount: { minor: -1500n, currency: "PLN" },
          payee: "Cafe",
          title: "Coffee",
        };
        const repeatedConflictPreview = await previewReconcile(tx, plnA.id, [
          repeatedConflictRow,
          repeatedConflictRow,
        ]);
        expect(
          repeatedConflictPreview.decisions.map((d) => ({
            decision: d.decision,
            reason: d.reason,
          })),
        ).toEqual([
          { decision: "conflict", reason: "SOURCE_ID_PAYLOAD_CONFLICT" },
          { decision: "conflict", reason: "SOURCE_ID_PAYLOAD_CONFLICT" },
        ]);

        // 5d. Skipping primary row 0 lets identical row 1 be evaluated cleanly and imported!
        const skipPrimaryCommit = await reconcileDetailed(tx, plnA.id, dupBatch, {
          resolutions: { 0: "skip" },
        });
        expect(skipPrimaryCommit.decisions.map((d) => d.decision)).toEqual([
          "skip",
          "import",
        ]);
        expect(skipPrimaryCommit.postedIds).toHaveLength(1);
        expect(skipPrimaryCommit.decisions[1]!.transactionId).toBe(
          skipPrimaryCommit.postedIds[0],
        );
      },
      { pool: appPool },
    );

    // --- 6. Sliding-window date boundaries (±3d matches; ±4d does not match) ---
    await withScope(
      ctx,
      async (tx) => {
        const edge3Out = await reconcile(tx, plnA.id, [
          {
            sourceId: "win-3-out",
            booked: "2025-06-10",
            occurred: "2025-06-10",
            amount: { minor: -7777n, currency: "PLN" },
            payee: "Transfer",
            title: "3 days apart",
          },
          {
            sourceId: "win-4-out",
            booked: "2025-07-10",
            occurred: "2025-07-10",
            amount: { minor: -8888n, currency: "PLN" },
            payee: "Transfer",
            title: "4 days apart",
          },
        ]);
        const edgeIn = await reconcile(tx, plnB.id, [
          {
            sourceId: "win-3-in",
            booked: "2025-06-13",
            occurred: "2025-06-10",
            amount: { minor: 7777n, currency: "PLN" },
            payee: "Transfer",
            title: "3 days apart",
          },
          {
            sourceId: "win-4-in",
            booked: "2025-07-14",
            occurred: "2025-07-10",
            amount: { minor: 8888n, currency: "PLN" },
            payee: "Transfer",
            title: "4 days apart",
          },
        ]);
        expect(edge3Out).toHaveLength(2);
        expect(edgeIn).toHaveLength(2);

        const boundaryPairs = await tx.client.query<{
          left_transaction_id: string;
          status: string;
        }>(
          `SELECT left_transaction_id, status
           FROM public.transfer_pairs
           WHERE left_transaction_id = ANY($1::uuid[])`,
          [edge3Out],
        );
        expect(boundaryPairs.rows).toHaveLength(1);
        expect(boundaryPairs.rows[0]!.left_transaction_id).toBe(edge3Out[0]);
        expect(boundaryPairs.rows[0]!.status).toBe("confirmed");
      },
      { pool: appPool },
    );

    // --- 3. Concurrent reconcile (backfill + detectTransfers) vs pairDetailed / confirmTransferPair: zero 40P01 deadlocks ---
    const raceSeed = await withScope(
      ctx,
      async (tx) => {
        const csvIds = await reconcile(
          tx,
          plnA.id,
          [
            {
              sourceId: null,
              booked: "2025-08-01",
              occurred: "2025-08-01",
              amount: { minor: -3100n, currency: "PLN" },
              payee: "Race Transfer",
              title: "Leg A",
            },
          ],
          { detectTransfers: false },
        );
        const counterpartIds = await reconcile(
          tx,
          plnB.id,
          [
            {
              sourceId: "race-in-1",
              booked: "2025-08-01",
              occurred: "2025-08-01",
              amount: { minor: 3100n, currency: "PLN" },
              payee: "Race Transfer",
              title: "Leg B",
            },
          ],
          { detectTransfers: false },
        );
        return { leftId: csvIds[0]!, rightId: counterpartIds[0]! };
      },
      { pool: appPool },
    );

    // Run source_id backfill + new post (detectTransfers) concurrently with explicit pairDetailed on the EXACT SAME transaction!
    await Promise.all([
      withScope(
        ctx,
        (tx) =>
          reconcile(tx, plnA.id, [
            {
              sourceId: "race-backfill-psd2",
              booked: "2025-08-02",
              occurred: "2025-08-01",
              amount: { minor: -3100n, currency: "PLN" },
              payee: "Race Transfer",
              title: "Leg A",
            },
            {
              sourceId: "race-new-tx",
              booked: "2025-08-02",
              occurred: "2025-08-02",
              amount: { minor: -999n, currency: "PLN" },
              payee: "Race Shop",
              title: "Concurrent purchase",
            },
          ]),
        { pool: appPool },
      ),
      withScope(
        ctx,
        (tx) => pairDetailed(tx, raceSeed.leftId, raceSeed.rightId),
        { pool: appPool },
      ),
    ]);

    // Verify both operations succeeded cleanly with backfilled source_id and confirmed pair
    await withScope(
      ctx,
      async (tx) => {
        const txCheck = await tx.client.query<{ source_id: string | null }>(
          "SELECT source_id FROM public.transactions WHERE id = $1::uuid",
          [raceSeed.leftId],
        );
        expect(txCheck.rows[0]!.source_id).toBe("race-backfill-psd2");

        const pairCheck = await tx.client.query<{ status: string }>(
          `SELECT status FROM public.transfer_pairs
           WHERE left_transaction_id = $1::uuid
             AND right_transaction_id = $2::uuid
             AND status = 'confirmed'`,
          [raceSeed.leftId, raceSeed.rightId],
        );
        expect(pairCheck.rows).toHaveLength(1);
      },
      { pool: appPool },
    );

    // --- Fix Round 2 regressions: within-batch source_id propagation AFTER explicit "import" resolutions ---
    await withScope(
      ctx,
      async (tx) => {
        const makeBatch = async (): Promise<string> => {
          const res = await tx.client.query<{ id: string }>(
            `INSERT INTO public.import_batches (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, format, parser_id, input_hash, status, row_count, expires_at
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, 'csv', 'test-csv', $5::text, 'preview', 0, now() + interval '1 hour'
             )
             RETURNING id`,
            [
              owner.workspaceId,
              plnA.scopeId,
              owner.userId,
              plnA.id,
              "c".repeat(64),
            ],
          );
          return res.rows[0]!.id;
        };

        // Case 1: Primary row matches source_id IS NULL DB row T_csv via FINGERPRINT_MATCH,
        // identical row 1 shares new sourceId, caller resolves { 0: "import" } ->
        // row 1 & import_rows[1] MUST link to newly posted T_new (NOT T_csv!).
        const [csvTxId] = await reconcile(tx, plnA.id, [
          {
            sourceId: null,
            booked: "2025-09-01",
            occurred: "2025-09-01",
            amount: { minor: -1450n, currency: "PLN" },
            payee: "Bakery FR2",
            title: "Sourdough",
          },
        ]);
        expect(csvTxId).toBeTruthy();

        const fpDupRow: BankRow = {
          sourceId: "fr2-fp-override-1",
          booked: "2025-09-01",
          occurred: "2025-09-01",
          amount: { minor: -1450n, currency: "PLN" },
          payee: "Bakery FR2",
          title: "Sourdough",
        };
        const fpBatchId = await makeBatch();
        const fpResult = await reconcileDetailed(
          tx,
          plnA.id,
          [fpDupRow, fpDupRow],
          {
            batchId: fpBatchId,
            resolutions: { 0: "import" },
            onConflict: "throw",
          },
        );
        expect(fpResult.postedIds).toHaveLength(1);
        const newFpTxId = fpResult.postedIds[0]!;
        expect(newFpTxId).not.toBe(csvTxId);
        expect(fpResult.decisions.map((d) => d.decision)).toEqual([
          "import",
          "duplicate",
        ]);
        expect(fpResult.decisions[0]!.transactionId).toBe(newFpTxId);
        expect(fpResult.decisions[1]!.transactionId).toBe(newFpTxId);
        expect(fpResult.duplicateIds).toEqual([newFpTxId]);

        const fpImportRows = await tx.client.query<{
          row_index: number;
          decision: string;
          transaction_id: string | null;
        }>(
          `SELECT row_index, decision, transaction_id
           FROM public.import_rows
           WHERE batch_id = $1::uuid
           ORDER BY row_index ASC`,
          [fpBatchId],
        );
        expect(fpImportRows.rows).toEqual([
          { row_index: 0, decision: "import", transaction_id: newFpTxId },
          { row_index: 1, decision: "duplicate", transaction_id: newFpTxId },
        ]);

        // Original T_csv was NOT backfilled since row 0 was overridden to import
        const origCsvCheck = await tx.client.query<{ source_id: string | null }>(
          "SELECT source_id FROM public.transactions WHERE id = $1::uuid",
          [csvTxId!],
        );
        expect(origCsvCheck.rows[0]!.source_id).toBeNull();

        // Case 2: Primary row hits AMBIGUOUS_DATE_MATCH with identical repeated sourceId row 1 ->
        // without resolution both are conflict; with { 0: "import" } + onConflict: "throw",
        // row 0 imports T_new, row 1 stays duplicate linked to T_new, and batch commits cleanly!
        await reconcile(tx, plnA.id, [
          {
            sourceId: null,
            booked: "2025-10-10",
            occurred: null,
            amount: { minor: -1750n, currency: "PLN" },
            payee: "Roaster FR2",
            title: "Pour over",
          },
          {
            sourceId: null,
            booked: "2025-10-12",
            occurred: null,
            amount: { minor: -1750n, currency: "PLN" },
            payee: "Roaster FR2",
            title: "Pour over",
          },
        ]);

        const ambDupRow: BankRow = {
          sourceId: "fr2-amb-override-1",
          booked: "2025-10-11",
          occurred: null,
          amount: { minor: -1750n, currency: "PLN" },
          payee: "Roaster FR2",
          title: "Pour over",
        };
        const ambPreview = await previewReconcile(tx, plnA.id, [
          ambDupRow,
          ambDupRow,
        ]);
        expect(
          ambPreview.decisions.map((d) => ({
            decision: d.decision,
            reason: d.reason,
          })),
        ).toEqual([
          { decision: "conflict", reason: "AMBIGUOUS_DATE_MATCH" },
          { decision: "conflict", reason: "AMBIGUOUS_DATE_MATCH" },
        ]);

        const ambBatchId = await makeBatch();
        const ambResult = await reconcileDetailed(
          tx,
          plnA.id,
          [ambDupRow, ambDupRow],
          {
            batchId: ambBatchId,
            resolutions: { 0: "import" },
            onConflict: "throw",
          },
        );
        expect(ambResult.conflicts).toEqual([]);
        expect(ambResult.postedIds).toHaveLength(1);
        const newAmbTxId = ambResult.postedIds[0]!;
        expect(ambResult.decisions.map((d) => d.decision)).toEqual([
          "import",
          "duplicate",
        ]);
        expect(ambResult.decisions[0]!.transactionId).toBe(newAmbTxId);
        expect(ambResult.decisions[1]!.transactionId).toBe(newAmbTxId);
        expect(ambResult.duplicateIds).toEqual([newAmbTxId]);

        const ambBatchState = await tx.client.query<{ status: string }>(
          "SELECT status FROM public.import_batches WHERE id = $1::uuid",
          [ambBatchId],
        );
        expect(ambBatchState.rows[0]!.status).toBe("committed");

        const ambImportRows = await tx.client.query<{
          row_index: number;
          decision: string;
          transaction_id: string | null;
        }>(
          `SELECT row_index, decision, transaction_id
           FROM public.import_rows
           WHERE batch_id = $1::uuid
           ORDER BY row_index ASC`,
          [ambBatchId],
        );
        expect(ambImportRows.rows).toEqual([
          { row_index: 0, decision: "import", transaction_id: newAmbTxId },
          { row_index: 1, decision: "duplicate", transaction_id: newAmbTxId },
        ]);

        // Case 3: Expired preview batch (status='preview' AND expires_at <= now()) MUST be rejected with IMPORT_BATCH_EXPIRED
        const expiredBatchRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, format, parser_id, input_hash, status, row_count, expires_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, 'csv', 'test-csv', $5::text, 'preview', 0, now() - interval '1 minute'
           )
           RETURNING id`,
          [
            owner.workspaceId,
            plnA.scopeId,
            owner.userId,
            plnA.id,
            "e".repeat(64),
          ],
        );
        const expiredBatchId = expiredBatchRes.rows[0]!.id;
        const freshRow: BankRow = {
          sourceId: "expired-batch-row-1",
          booked: "2025-11-01",
          occurred: "2025-11-01",
          amount: { minor: -1000n, currency: "PLN" },
          payee: "Expired Test",
          title: "Should reject",
        };
        await expect(
          previewReconcile(tx, plnA.id, [freshRow], {
            batchId: expiredBatchId,
          }),
        ).rejects.toMatchObject({
          statusCode: 409,
          code: "IMPORT_BATCH_EXPIRED",
        });
        await expect(
          reconcileDetailed(tx, plnA.id, [freshRow], {
            batchId: expiredBatchId,
          }),
        ).rejects.toMatchObject({
          statusCode: 409,
          code: "IMPORT_BATCH_EXPIRED",
        });
      },
      { pool: appPool },
    );
  });
});
