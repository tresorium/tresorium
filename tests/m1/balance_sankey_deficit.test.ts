import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  buildSankeyGraph,
  comparePeriods,
  computeDeltaPercentBps,
  computeShareBps,
  type Report,
  report,
  yearlyBreakdown,
} from "../../packages/core/src/analytics.js";
import { post, split } from "../../packages/core/src/ledger.js";
import type { Quote } from "../../packages/core/src/ports.js";
import { pair } from "../../packages/core/src/reconcile.js";
import { ValidationError } from "../../packages/core/src/types.js";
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
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function plnIdentityQuote(day: string): Quote {
  return {
    instrument: "PLN/PLN",
    currency: "PLN",
    value: { n: 1n, d: 1n },
    at: `${day}T00:00:00.000Z`,
    source: "identity",
    basis: "fixing",
  };
}

function assertSankeyInvariants(rep: Report): void {
  expect(rep.inflow).toBe(rep.income + rep.deficit);
  expect(rep.outflow).toBe(rep.expense + rep.savings);
  expect(rep.inflow).toBe(rep.outflow);

  const nodeById = new Map(rep.nodes.map((n) => [n.id, n]));
  const edgeKeys = new Set<string>();
  const incomingByNode = new Map<string, bigint>();
  const outgoingByNode = new Map<string, bigint>();

  for (const flow of rep.flows) {
    // Strictly positive edges, finite positive normalized weight
    expect(flow.amountMinor).toBeGreaterThan(0n);
    expect(Number.isFinite(flow.normalizedWeight)).toBe(true);
    expect(flow.normalizedWeight).toBeGreaterThan(0);

    // Source and target exist and strictly advance depth (DAG, zero cycles)
    const src = nodeById.get(flow.source);
    const dst = nodeById.get(flow.target);
    expect(src, `Missing source node ${flow.source}`).toBeDefined();
    expect(dst, `Missing target node ${flow.target}`).toBeDefined();
    expect(src!.depth).toBeLessThan(dst!.depth);

    // No duplicate (source, target) edges
    const edgeKey = `${flow.source}->${flow.target}`;
    expect(edgeKeys.has(edgeKey), `Duplicate Sankey edge ${edgeKey}`).toBe(
      false,
    );
    edgeKeys.add(edgeKey);

    outgoingByNode.set(
      flow.source,
      (outgoingByNode.get(flow.source) ?? 0n) + flow.amountMinor,
    );
    incomingByNode.set(
      flow.target,
      (incomingByNode.get(flow.target) ?? 0n) + flow.amountMinor,
    );
  }

  // Exact flow conservation at every intermediate node (including pool & parents)
  for (const node of rep.nodes) {
    expect(node.amountMinor).toBeGreaterThan(0n);
    const inc = incomingByNode.get(node.id) ?? 0n;
    const out = outgoingByNode.get(node.id) ?? 0n;
    if (inc > 0n && out > 0n) {
      expect(
        inc,
        `Flow conservation violated at intermediate node ${node.id}`,
      ).toBe(out);
      expect(inc).toBe(node.amountMinor);
    }
  }

  if (rep.inflow > 0n) {
    expect(incomingByNode.get("pool") ?? 0n).toBe(rep.inflow);
    expect(outgoingByNode.get("pool") ?? 0n).toBe(rep.outflow);
  } else {
    expect(rep.nodes).toHaveLength(0);
    expect(rep.flows).toHaveLength(0);
  }
}

describe("M1-17 · Analytics math & Sankey pure invariants", () => {
  it("computes shares and percentage deltas safely with null on zero baseline", () => {
    expect(computeShareBps(2500n, 10000n)).toBe(2500);
    expect(computeShareBps(1n, 3n)).toBe(3333);
    expect(computeShareBps(2n, 3n)).toBe(6667);
    expect(computeShareBps(100n, 0n)).toBeNull();

    // Zero in reference period -> strictly null (never Infinity, NaN, or 100%)
    expect(computeDeltaPercentBps(0n, 5000n)).toBeNull();
    expect(computeDeltaPercentBps(0n, 0n)).toBeNull();
    expect(computeDeltaPercentBps(0n, -5000n)).toBeNull();

    // Non-zero reference period -> exact integer basis points
    expect(computeDeltaPercentBps(10000n, 12000n)).toBe(2000);
    expect(computeDeltaPercentBps(10000n, 7500n)).toBe(-2500);
    expect(computeDeltaPercentBps(10000n, 0n)).toBe(-10000);
  });

  it("balances deficit financing and preserves bigint precision above MAX_SAFE_INTEGER", () => {
    const huge = 9_007_199_254_740_993n;
    const graph = buildSankeyGraph({
      view: "all",
      from: "2025-01-01",
      to: "2025-02-01",
      incomeGroups: [
        {
          key: "income:salary",
          categoryId: null,
          parentCategoryId: null,
          name: "Salary",
          kind: "income",
          amountMinor: huge,
          directAmountMinor: huge,
          shareBps: 10000,
          isUncategorized: false,
          isRefundSurplus: false,
          isTransferFees: false,
          children: [],
          drillDown: {
            view: "all",
            from: "2025-01-01",
            to: "2025-02-01",
            categoryId: null,
          },
        },
      ],
      expenseGroups: [
        {
          key: "expense:housing",
          categoryId: null,
          parentCategoryId: null,
          name: "Housing",
          kind: "expense",
          amountMinor: huge + 2000n,
          directAmountMinor: huge + 2000n,
          shareBps: 10000,
          isUncategorized: false,
          isRefundSurplus: false,
          isTransferFees: false,
          children: [],
          drillDown: {
            view: "all",
            from: "2025-01-01",
            to: "2025-02-01",
            categoryId: null,
          },
        },
      ],
      income: huge,
      expense: huge + 2000n,
    });

    expect(graph.deficit).toBe(2000n);
    expect(graph.savings).toBe(0n);
    expect(graph.inflow).toBe(huge + 2000n);
    expect(graph.outflow).toBe(huge + 2000n);
    expect(graph.flows.every((f) => f.amountMinor > 0n)).toBe(true);
    expect(
      graph.flows.every(
        (f) => Number.isFinite(f.normalizedWeight) && f.normalizedWeight > 0,
      ),
    ).toBe(true);
    const deficitEdge = graph.flows.find((f) => f.source === "deficit");
    expect(deficitEdge?.amountMinor).toBe(2000n);
    expect(deficitEdge?.target).toBe("pool");
  });
});

describe("M1-17 · Dashboard, Cashflow & Sankey analytics (PG 18.7 FORCE RLS + HTTP API)", () => {
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let keyring: ReturnType<typeof createKeyring>;
  let tmpDir: string;

  const baseUrl = "http://localhost:3000";

  async function signUpUser(name: string): Promise<{
    userId: string;
    workspaceId: string;
    jar: Map<string, string>;
    csrfToken: string;
  }> {
    const email = `analytics-${crypto.randomBytes(6).toString("hex")}@tresorium.test`;
    const password = `Analytics!-${crypto.randomBytes(8).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: baseUrl,
        "content-type": "application/json",
      },
      payload: { email, password, name },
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
    for (const [k, v] of extractSetCookies(
      csrfRes.headers["set-cookie"],
    ).entries()) {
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

  async function apiCreateAccount(
    user: { jar: Map<string, string>; csrfToken: string },
    body: {
      name: string;
      kind: string;
      currency: string;
      visibility?: "shared" | "private";
      openingBalanceMinor: string;
      openingBalanceOn: string;
    },
    extraHeaders: Record<string, string> = {},
  ): Promise<{ id: string; scopeId: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": `acc-${crypto.randomUUID()}`,
        "content-type": "application/json",
        ...extraHeaders,
      },
      payload: body,
    });
    expect(res.statusCode).toBe(201);
    const json = res.json() as { account: { id: string; scopeId: string } };
    return json.account;
  }

  async function apiCreateCategory(
    user: { jar: Map<string, string>; csrfToken: string },
    body: {
      name: string;
      kind: "expense" | "income" | "transfer";
      visibility?: "shared" | "private";
      parentCategoryId?: string | null;
    },
  ): Promise<{ id: string; name: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": `cat-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: body,
    });
    expect(res.statusCode).toBe(201);
    const json = res.json() as { category: { id: string; name: string } };
    return json.category;
  }

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m1-17-"));
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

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

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      scopePool: appPool,
      verifyMigrations: true,
      rateLimit: false,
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
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("balance_sankey_deficit: income 10000, expenses 12000, confirmed transfer 5000 -> deficit 2000n, inflow === outflow, zero negative edges, no double parent", async () => {
    const owner = await signUpUser("Deficit Owner");
    const checking = await apiCreateAccount(owner, {
      name: "Main Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "50000",
      openingBalanceOn: "2025-01-01",
    });
    const savings = await apiCreateAccount(owner, {
      name: "Reserve Savings",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "10000",
      openingBalanceOn: "2025-01-01",
    });

    const catSalary = await apiCreateCategory(owner, {
      name: "Salary",
      kind: "income",
      visibility: "shared",
    });
    const catHousing = await apiCreateCategory(owner, {
      name: "Housing",
      kind: "expense",
      visibility: "shared",
    });
    const catLiving = await apiCreateCategory(owner, {
      name: "Living",
      kind: "expense",
      visibility: "shared",
    });

    const ctx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };

    const rep = await withScope(
      ctx,
      async (tx) => {
        // Income: +10000n
        await post(
          tx,
          checking.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-01-05",
            amount: { minor: 10000n, currency: "PLN" },
            payee: "Employer",
            title: "January salary",
          },
          plnIdentityQuote("2025-01-05"),
          { categoryId: catSalary.id },
        );

        // Expenses: -8000n + -4000n = -12000n
        await post(
          tx,
          checking.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-01-08",
            amount: { minor: -8000n, currency: "PLN" },
            payee: "Landlord",
            title: "Rent",
          },
          plnIdentityQuote("2025-01-08"),
          { categoryId: catHousing.id },
        );
        await post(
          tx,
          checking.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-01-12",
            amount: { minor: -4000n, currency: "PLN" },
            payee: "Market",
            title: "Groceries",
          },
          plnIdentityQuote("2025-01-12"),
          { categoryId: catLiving.id },
        );

        // Internal transfer: -5000n from checking, +5000n to savings, confirmed pair
        const outLeg = await post(
          tx,
          checking.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-01-15",
            amount: { minor: -5000n, currency: "PLN" },
            payee: "Own transfer",
            title: "To reserve",
          },
          plnIdentityQuote("2025-01-15"),
        );
        const inLeg = await post(
          tx,
          savings.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-01-15",
            amount: { minor: 5000n, currency: "PLN" },
            payee: "Own transfer",
            title: "From checking",
          },
          plnIdentityQuote("2025-01-15"),
        );
        await pair(tx, outLeg, inLeg);

        return report(tx, "all", "2025-01-01", "2025-02-01", {
          balanceAsOf: "2025-01-31",
        });
      },
      { pool: appPool },
    );

    expect(rep.income).toBe(10000n);
    expect(rep.expense).toBe(12000n);
    expect(rep.savings).toBe(0n);
    expect(rep.deficit).toBe(2000n);
    expect(rep.net).toBe(-2000n);
    expect(rep.inflow).toBe(12000n);
    expect(rep.outflow).toBe(12000n);
    expect(rep.inflow).toBe(rep.outflow);
    expect(rep.transferVolume).toBe(5000n);
    expect(rep.transferFees).toBe(0n);

    assertSankeyInvariants(rep);

    const deficitFlow = rep.flows.find(
      (f) => f.source === "deficit" && f.target === "pool",
    );
    expect(deficitFlow).toBeDefined();
    expect(deficitFlow?.amountMinor).toBe(2000n);
    expect(rep.flows.find((f) => f.target === "savings")).toBeUndefined();

    // Current account balances are reported separately from cashflow:
    // Checking: 50000 + 10000 - 8000 - 4000 - 5000 = 43000n
    // Savings:  10000 + 5000 = 15000n
    // Total: 58000n (matches 60000 opening - 2000 net deficit)
    const chkBal = rep.accountBalances.find((a) => a.accountId === checking.id);
    const savBal = rep.accountBalances.find((a) => a.accountId === savings.id);
    expect(chkBal?.balanceMinor).toBe(43000n);
    expect(savBal?.balanceMinor).toBe(15000n);
    expect(
      rep.balancesByCurrency.find((c) => c.currency === "PLN")?.totalMinor,
    ).toBe(58000n);
  });

  it("never double-counts split parents, handles 2-level category rollups, refunds, refund surplus, voided rows, and transfer fees", async () => {
    const owner = await signUpUser("Split & Refund Owner");
    const accA = await apiCreateAccount(owner, {
      name: "Account A",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });
    const accB = await apiCreateAccount(owner, {
      name: "Account B",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });

    const catIncome = await apiCreateCategory(owner, {
      name: "Consulting",
      kind: "income",
      visibility: "shared",
    });
    const catFood = await apiCreateCategory(owner, {
      name: "Food",
      kind: "expense",
      visibility: "shared",
    });
    const catGroceries = await apiCreateCategory(owner, {
      name: "Groceries",
      kind: "expense",
      visibility: "shared",
      parentCategoryId: catFood.id,
    });
    const catDining = await apiCreateCategory(owner, {
      name: "Dining",
      kind: "expense",
      visibility: "shared",
      parentCategoryId: catFood.id,
    });
    const catShopping = await apiCreateCategory(owner, {
      name: "Shopping",
      kind: "expense",
      visibility: "shared",
    });
    const catElectronics = await apiCreateCategory(owner, {
      name: "Electronics",
      kind: "expense",
      visibility: "shared",
    });

    const ctx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };

    const rep = await withScope(
      ctx,
      async (tx) => {
        // Income: +20000n
        await post(
          tx,
          accA.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-02-02",
            amount: { minor: 20000n, currency: "PLN" },
            payee: "Client",
            title: "Invoice",
          },
          plnIdentityQuote("2025-02-02"),
          { categoryId: catIncome.id },
        );

        // Split transaction: parent -3000n split into -1000n Groceries + -2000n Dining
        const splitTxId = await post(
          tx,
          accA.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-02-05",
            amount: { minor: -3000n, currency: "PLN" },
            payee: "Superstore",
            title: "Food + cafe",
          },
          plnIdentityQuote("2025-02-05"),
        );
        await split(tx, splitTxId, [
          { category: catGroceries.id, minor: -1000n },
          { category: catDining.id, minor: -2000n },
        ]);

        // Direct expense on parent Food: -500n (Food total = 3500n, NOT 6500n!)
        await post(
          tx,
          accA.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-02-06",
            amount: { minor: -500n, currency: "PLN" },
            payee: "Bakery",
            title: "Bread",
          },
          plnIdentityQuote("2025-02-06"),
          { categoryId: catFood.id },
        );

        // Refund in Shopping: -5000n purchase + +1200n refund -> net 3800n expense
        await post(
          tx,
          accA.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-02-07",
            amount: { minor: -5000n, currency: "PLN" },
            payee: "Store",
            title: "Jacket",
          },
          plnIdentityQuote("2025-02-07"),
          { categoryId: catShopping.id },
        );
        await post(
          tx,
          accA.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-02-10",
            amount: { minor: 1200n, currency: "PLN" },
            payee: "Store",
            title: "Partial refund",
          },
          plnIdentityQuote("2025-02-10"),
          { categoryId: catShopping.id },
        );

        // Net refund surplus in Electronics: -1000n purchase + +2500n return -> +1500n inflow, 0 expense
        await post(
          tx,
          accA.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-02-11",
            amount: { minor: -1000n, currency: "PLN" },
            payee: "TechShop",
            title: "Cable",
          },
          plnIdentityQuote("2025-02-11"),
          { categoryId: catElectronics.id },
        );
        await post(
          tx,
          accA.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-02-12",
            amount: { minor: 2500n, currency: "PLN" },
            payee: "TechShop",
            title: "Returned monitor from Jan",
          },
          plnIdentityQuote("2025-02-12"),
          { categoryId: catElectronics.id },
        );

        // Confirmed transfer with fee 150n
        const tLeft = await post(
          tx,
          accA.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-02-14",
            amount: { minor: -4150n, currency: "PLN" },
            payee: "Wire",
            title: "Transfer out",
          },
          plnIdentityQuote("2025-02-14"),
        );
        const tRight = await post(
          tx,
          accB.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-02-14",
            amount: { minor: 4000n, currency: "PLN" },
            payee: "Wire",
            title: "Transfer in",
          },
          plnIdentityQuote("2025-02-14"),
        );
        await pair(tx, tLeft, tRight, { feeMinor: 150n });

        // Voided transaction (must be ignored completely)
        const voidId = await post(
          tx,
          accA.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-02-15",
            amount: { minor: -99999n, currency: "PLN" },
            payee: "Mistake",
            title: "Voided",
          },
          plnIdentityQuote("2025-02-15"),
          { categoryId: catShopping.id },
        );
        await tx.client.query(
          `UPDATE public.transactions
           SET status = 'voided', voided_at = now(), revision = revision + 1
           WHERE id = $1::uuid`,
          [voidId],
        );

        return report(tx, "all", "2025-02-01", "2025-03-01", {
          balanceAsOf: "2025-02-28",
        });
      },
      { pool: appPool },
    );

    // Income = 20000 (Consulting) + 1500 (Electronics net refund surplus) = 21500
    // Expense = 3500 (Food: 1000+2000+500) + 3800 (Shopping: 5000-1200) + 150 (Transfer fee) = 7450
    // Savings = 21500 - 7450 = 14050, Deficit = 0
    expect(rep.income).toBe(21500n);
    expect(rep.expense).toBe(7450n);
    expect(rep.transferFees).toBe(150n);
    expect(rep.savings).toBe(14050n);
    expect(rep.deficit).toBe(0n);
    expect(rep.inflow).toBe(21500n);
    expect(rep.outflow).toBe(21500n);
    assertSankeyInvariants(rep);

    // Verify Food parent group & children without double parent
    const foodGroup = rep.groups.find(
      (g) => g.categoryId === catFood.id && g.kind === "expense",
    );
    expect(foodGroup).toBeDefined();
    expect(foodGroup?.amountMinor).toBe(3500n);
    expect(foodGroup?.directAmountMinor).toBe(500n);
    expect(foodGroup?.children).toHaveLength(2);
    expect(
      foodGroup?.children.find((c) => c.categoryId === catGroceries.id)
        ?.amountMinor,
    ).toBe(1000n);
    expect(
      foodGroup?.children.find((c) => c.categoryId === catDining.id)
        ?.amountMinor,
    ).toBe(2000n);

    // Parent node appears exactly once from pool, and fans out to Groceries + Dining + direct
    const poolToFood = rep.flows.filter(
      (f) => f.source === "pool" && f.target === `expense:cat:${catFood.id}`,
    );
    expect(poolToFood).toHaveLength(1);
    expect(poolToFood[0]!.amountMinor).toBe(3500n);

    const foodSubFlows = rep.flows.filter(
      (f) => f.source === `expense:cat:${catFood.id}`,
    );
    expect(foodSubFlows).toHaveLength(3);
    expect(
      foodSubFlows.reduce((acc, f) => acc + f.amountMinor, 0n),
    ).toBe(3500n);

    // Shopping netted to 3800n (refund reduced expense, no separate income)
    const shoppingGroup = rep.groups.find(
      (g) => g.categoryId === catShopping.id,
    );
    expect(shoppingGroup?.amountMinor).toBe(3800n);
    expect(shoppingGroup?.kind).toBe("expense");
  });

  it("enforces half-open [from, to) boundaries, frozen FX snapshots vs separate balances, and zero-baseline comparison + yearly breakdown", async () => {
    const owner = await signUpUser("FX & Range Owner");
    const usdAcc = await apiCreateAccount(owner, {
      name: "USD Wallet",
      kind: "checking",
      currency: "USD",
      visibility: "shared",
      openingBalanceMinor: "10000", // $100.00
      openingBalanceOn: "2025-01-01",
    });
    const plnAcc = await apiCreateAccount(owner, {
      name: "PLN Wallet",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });

    const catCloud = await apiCreateCategory(owner, {
      name: "Cloud",
      kind: "expense",
      visibility: "shared",
    });
    const catTravel = await apiCreateCategory(owner, {
      name: "Travel",
      kind: "expense",
      visibility: "shared",
    });

    const ctx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };

    const usdAt4: Quote = {
      instrument: "USD/PLN",
      currency: "PLN",
      value: { n: 4n, d: 1n },
      at: "2025-03-01T00:00:00.000Z",
      source: "nbp-a",
      basis: "fixing",
    };

    await withScope(
      ctx,
      async (tx) => {
        // Exactly on `from` (2025-03-01): -$10.00 USD frozen at 4.00 PLN/USD -> -4000n PLN
        await post(
          tx,
          usdAcc.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-03-01",
            amount: { minor: -1000n, currency: "USD" },
            payee: "CloudHost",
            title: "March invoice",
          },
          usdAt4,
          { categoryId: catCloud.id },
        );

        // Exactly on `to` (2025-04-01): MUST be excluded from [2025-03-01, 2025-04-01) and included in April
        await post(
          tx,
          plnAcc.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-04-01",
            amount: { minor: -5000n, currency: "PLN" },
            payee: "CloudHost",
            title: "April invoice",
          },
          plnIdentityQuote("2025-04-01"),
          { categoryId: catCloud.id },
        );
        await post(
          tx,
          plnAcc.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-04-10",
            amount: { minor: -3000n, currency: "PLN" },
            payee: "Railways",
            title: "Ticket (zero in March!)",
          },
          plnIdentityQuote("2025-04-10"),
          { categoryId: catTravel.id },
        );
      },
      { pool: appPool },
    );

    // Insert a newer market quote at 5.00 PLN/USD for 2025-04-15 (must NOT alter March historical report!)
    await adminPool.query(
      `INSERT INTO public.market_quotes (
         source, table_number, instrument, currency, effective_day, quoted_at, basis, value_n, value_d
       )
       VALUES ('nbp-a', '070/A/NBP/2025', 'USD/PLN', 'PLN', '2025-04-15', '2025-04-15T10:00:00Z', 'fixing', 5, 1)
       ON CONFLICT (source, license_tier, instrument, mic, currency, basis, interval, effective_day)
       WHERE is_current = true AND interval = '1day'
       DO UPDATE SET value_n = EXCLUDED.value_n, value_d = EXCLUDED.value_d`,
    );

    const { march, april, comparison, febVsMarch, year2025 } = await withScope(
      ctx,
      async (tx) => {
        // Invalid ranges reject with 422 INVALID_DATE_RANGE
        await expect(
          report(tx, "all", "2025-03-01", "2025-03-01"),
        ).rejects.toMatchObject({
          statusCode: 422,
          code: "INVALID_DATE_RANGE",
        });
        await expect(
          report(tx, "all", "2025-04-01", "2025-03-01"),
        ).rejects.toMatchObject({
          statusCode: 422,
          code: "INVALID_DATE_RANGE",
        });

        const marchRep = await report(tx, "all", "2025-03-01", "2025-04-01", {
          balanceAsOf: "2025-04-20",
        });
        const aprilRep = await report(tx, "all", "2025-04-01", "2025-05-01", {
          balanceAsOf: "2025-04-20",
        });
        const comp = await comparePeriods(
          tx,
          "all",
          { from: "2025-03-01", to: "2025-04-01" },
          { from: "2025-04-01", to: "2025-05-01" },
          { balanceAsOf: "2025-04-20" },
        );
        const zeroBaseComp = await comparePeriods(
          tx,
          "all",
          { from: "2025-02-01", to: "2025-03-01" }, // 0n in Feb
          { from: "2025-03-01", to: "2025-04-01" },
          { balanceAsOf: "2025-04-20" },
        );
        const yr = await yearlyBreakdown(tx, "all", 2025, {
          balanceAsOf: "2025-04-20",
        });

        return {
          march: marchRep,
          april: aprilRep,
          comparison: comp,
          febVsMarch: zeroBaseComp,
          year2025: yr,
        };
      },
      { pool: appPool },
    );

    // March uses FROZEN 4.00 snapshot (4000n PLN), excludes April 1st
    expect(march.expense).toBe(4000n);
    expect(march.deficit).toBe(4000n);
    assertSankeyInvariants(march);

    // Separate current account balances use latest 5.00 quote for USD account ($90.00 -> 45000n PLN)
    const usdBal = march.accountBalances.find((a) => a.accountId === usdAcc.id);
    expect(usdBal?.balanceMinor).toBe(9000n);
    expect(usdBal?.currency).toBe("USD");
    expect(usdBal?.baseBalanceMinor).toBe(45000n);

    // April includes 2025-04-01 (5000n) + 2025-04-10 (3000n) = 8000n
    expect(april.expense).toBe(8000n);

    // Comparison March (4000n) vs April (8000n): +100.00% (+10000 bps)
    expect(comparison.totals.expense.deltaMinor).toBe(4000n);
    expect(comparison.totals.expense.deltaPercentBps).toBe(10000);
    // Cloud: 4000n -> 5000n = +25.00% (+2500 bps)
    const cloudComp = comparison.categories.find(
      (c) => c.categoryId === catCloud.id,
    );
    expect(cloudComp?.deltaMinor).toBe(1000n);
    expect(cloudComp?.deltaPercentBps).toBe(2500);
    // Travel: 0n in March -> 3000n in April => deltaPercentBps MUST be null!
    const travelComp = comparison.categories.find(
      (c) => c.categoryId === catTravel.id,
    );
    expect(travelComp?.referenceMinor).toBe(0n);
    expect(travelComp?.currentMinor).toBe(3000n);
    expect(travelComp?.deltaMinor).toBe(3000n);
    expect(travelComp?.deltaPercentBps).toBeNull();

    // Zero baseline month (Feb 0n -> March 4000n) => deltaPercentBps MUST be null!
    expect(febVsMarch.totals.expense.referenceMinor).toBe(0n);
    expect(febVsMarch.totals.expense.currentMinor).toBe(4000n);
    expect(febVsMarch.totals.expense.deltaPercentBps).toBeNull();

    // Yearly breakdown 2025: 12 months, March has null MoM % (Feb was 0n), April has +10000 bps MoM
    expect(year2025.months).toHaveLength(12);
    const yrMarch = year2025.months.find((m) => m.month === "2025-03");
    const yrApril = year2025.months.find((m) => m.month === "2025-04");
    expect(yrMarch?.expense).toBe(4000n);
    expect(yrMarch?.momExpenseDeltaPercentBps).toBeNull();
    expect(yrApril?.expense).toBe(8000n);
    expect(yrApril?.momExpenseDeltaPercentBps).toBe(10000);
    expect(year2025.summary.expense).toBe(12000n);
  });

  it("enforces view (mine/ours/all), cross-user FORCE RLS isolation, viewer 200 reads, HTTP /api/v1/reports/*, and filtered transaction drill-down", async () => {
    const owner = await signUpUser("Household Owner");
    const member = await signUpUser("Household Member");
    const viewer = await signUpUser("Household Viewer");

    // Add member & viewer into owner's workspace
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES
         ($1::uuid, $2::uuid, 'member', 'active'),
         ($1::uuid, $3::uuid, 'viewer', 'active')
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`,
      [owner.workspaceId, member.userId, viewer.userId],
    );
    await adminPool.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'private')
       ON CONFLICT (workspace_id, owner_user_id) WHERE visibility = 'private' DO NOTHING`,
      [owner.workspaceId, member.userId],
    );

    const wsHeader = { "x-workspace-id": owner.workspaceId };

    // Shared account + Owner private account + Member private account
    const sharedAcc = await apiCreateAccount(
      owner,
      {
        name: "Shared Household",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "0",
        openingBalanceOn: "2025-01-01",
      },
      wsHeader,
    );
    const ownerPrivateAcc = await apiCreateAccount(
      owner,
      {
        name: "Owner Private",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "0",
        openingBalanceOn: "2025-01-01",
      },
      wsHeader,
    );
    const memberPrivateAcc = await apiCreateAccount(
      member,
      {
        name: "Member Secret Private",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "0",
        openingBalanceOn: "2025-01-01",
      },
      wsHeader,
    );

    const sharedParentCat = await apiCreateCategory(owner, {
      name: "Home",
      kind: "expense",
      visibility: "shared",
    });
    const sharedChildCat = await apiCreateCategory(owner, {
      name: "Utilities",
      kind: "expense",
      visibility: "shared",
      parentCategoryId: sharedParentCat.id,
    });
    const ownerPrivateCat = await apiCreateCategory(owner, {
      name: "Hobbies",
      kind: "expense",
      visibility: "private",
    });

    // Post shared (-3000n Utilities), owner private (-1500n Hobbies), member private (-90000n secret)
    await withScope(
      {
        workspace_id: owner.workspaceId,
        user_id: owner.userId,
        role: "owner",
      },
      async (tx) => {
        await post(
          tx,
          sharedAcc.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-06-05",
            amount: { minor: -3000n, currency: "PLN" },
            payee: "PowerCo",
            title: "Electricity",
          },
          plnIdentityQuote("2025-06-05"),
          { categoryId: sharedChildCat.id },
        );
        // On `to` boundary (2025-07-01) - must NOT appear in June drill-down
        await post(
          tx,
          sharedAcc.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-07-01",
            amount: { minor: -4000n, currency: "PLN" },
            payee: "PowerCo",
            title: "July Electricity",
          },
          plnIdentityQuote("2025-07-01"),
          { categoryId: sharedChildCat.id },
        );
        await post(
          tx,
          ownerPrivateAcc.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-06-10",
            amount: { minor: -1500n, currency: "PLN" },
            payee: "HobbyShop",
            title: "Private kit",
          },
          plnIdentityQuote("2025-06-10"),
          { categoryId: ownerPrivateCat.id },
        );
      },
      { pool: appPool },
    );

    await withScope(
      {
        workspace_id: owner.workspaceId,
        user_id: member.userId,
        role: "member",
      },
      async (tx) => {
        await post(
          tx,
          memberPrivateAcc.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-06-12",
            amount: { minor: -90000n, currency: "PLN" },
            payee: "Secret",
            title: "Member private purchase",
          },
          plnIdentityQuote("2025-06-12"),
        );
      },
      { pool: appPool },
    );

    // Owner HTTP checks: mine = 1500, ours = 3000, all = 4500 (NEVER includes member's 90000!)
    const ownerMine = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=mine&from=2025-06-01&to=2025-07-01",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(ownerMine.statusCode).toBe(200);
    expect(ownerMine.json().report.expense).toBe("1500");

    const ownerOurs = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=ours&from=2025-06-01&to=2025-07-01",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(ownerOurs.statusCode).toBe(200);
    expect(ownerOurs.json().report.expense).toBe("3000");

    const ownerAll = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2025-06-01&to=2025-07-01",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(ownerAll.statusCode).toBe(200);
    expect(ownerAll.json().report.expense).toBe("4500");
    expect(ownerAll.json().report.deficit).toBe("4500");

    // Viewer gets 200 on cashflow, compare, and trend, seeing ONLY shared (3000), never owner/member private
    const viewerCashflow = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2025-06-01&to=2025-07-01",
      headers: { cookie: toCookieHeader(viewer.jar), ...wsHeader },
    });
    expect(viewerCashflow.statusCode).toBe(200);
    expect(viewerCashflow.json().report.expense).toBe("3000");

    const viewerCompare = await app.inject({
      method: "GET",
      url: "/api/v1/reports/compare?view=ours&fromA=2025-05-01&toA=2025-06-01&fromB=2025-06-01&toB=2025-07-01",
      headers: { cookie: toCookieHeader(viewer.jar), ...wsHeader },
    });
    expect(viewerCompare.statusCode).toBe(200);
    expect(viewerCompare.json().comparison.totals.expense.deltaPercentBps).toBeNull();
    expect(viewerCompare.json().comparison.totals.expense.currentMinor).toBe("3000");

    const viewerTrend = await app.inject({
      method: "GET",
      url: "/api/v1/reports/trend?view=ours&year=2025",
      headers: { cookie: toCookieHeader(viewer.jar), ...wsHeader },
    });
    expect(viewerTrend.statusCode).toBe(200);
    expect(viewerTrend.json().trend.months).toHaveLength(12);

    // Invalid date range returns 422 INVALID_DATE_RANGE
    const invalidRange = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2025-07-01&to=2025-06-01",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(invalidRange.statusCode).toBe(422);
    expect(invalidRange.json().code).toBe("INVALID_DATE_RANGE");

    // Filtered drill-down on GET /api/v1/transactions:
    // Parent category Home rolls up child Utilities, half-open [2025-06-01, 2025-07-01) excludes 2025-07-01,
    // view=ours excludes owner's private transaction
    const drillDownParent = await app.inject({
      method: "GET",
      url: `/api/v1/transactions?view=ours&from=2025-06-01&to=2025-07-01&categoryId=${sharedParentCat.id}`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(drillDownParent.statusCode).toBe(200);
    const drillTxs = drillDownParent.json().transactions as Array<{
      bookedOn: string;
      payee: string;
      amountMinor: string;
    }>;
    expect(drillTxs).toHaveLength(1);
    expect(drillTxs[0]!.bookedOn).toBe("2025-06-05");
    expect(drillTxs[0]!.amountMinor).toBe("-3000");

    // view=mine drill-down returns only owner's private transaction
    const drillDownMine = await app.inject({
      method: "GET",
      url: "/api/v1/transactions?view=mine&from=2025-06-01&to=2025-07-01",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(drillDownMine.statusCode).toBe(200);
    expect(drillDownMine.json().transactions).toHaveLength(1);
    expect(drillDownMine.json().transactions[0].amountMinor).toBe("-1500");

    // Verify ValidationError import is usable
    expect(new ValidationError("x").statusCode).toBe(422);
  });

  it("rejects foreign-currency transactions and transfers missing base_amount_minor with 422 MISSING_BASE_FX while allowing base-currency NULL fallback", async () => {
    const owner = await signUpUser("Missing Base FX Owner");
    const usdAcc = await apiCreateAccount(owner, {
      name: "USD Checking",
      kind: "checking",
      currency: "USD",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });
    const usdSav = await apiCreateAccount(owner, {
      name: "USD Savings",
      kind: "savings",
      currency: "USD",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });
    const plnAcc = await apiCreateAccount(owner, {
      name: "PLN Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });

    const ctx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };

    // 1. Base-currency (PLN) row with NULL base_amount_minor safely falls back to amount_minor
    await adminPool.query(
      `INSERT INTO public.transactions (
         workspace_id, scope_id, owner_user_id, visibility, account_id,
         booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid,
               '2025-08-05', -1200, 'PLN', NULL, NULL, 'Bakery', 'Same currency NULL base')`,
      [owner.workspaceId, plnAcc.scopeId, owner.userId, plnAcc.id],
    );

    const okRes = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2025-08-01&to=2025-09-01",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().report.expense).toBe("1200");

    // 2. Foreign-currency (USD) row with NULL base_amount_minor MUST fail with 422 MISSING_BASE_FX
    await adminPool.query(
      `INSERT INTO public.transactions (
         workspace_id, scope_id, owner_user_id, visibility, account_id,
         booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid,
               '2025-09-05', -5000, 'USD', NULL, NULL, 'ForeignShop', 'Missing FX')`,
      [owner.workspaceId, usdAcc.scopeId, owner.userId, usdAcc.id],
    );

    await withScope(
      ctx,
      async (tx) => {
        await expect(
          report(tx, "all", "2025-09-01", "2025-10-01"),
        ).rejects.toMatchObject({
          statusCode: 422,
          code: "MISSING_BASE_FX",
        });
      },
      { pool: appPool },
    );

    const errHttpRes = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2025-09-01&to=2025-10-01",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(errHttpRes.statusCode).toBe(422);
    expect(errHttpRes.json().code).toBe("MISSING_BASE_FX");

    // 3. Confirmed foreign-currency transfer with NULL base_amount_minor also rejects with 422 MISSING_BASE_FX
    const leftRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.transactions (
         workspace_id, scope_id, owner_user_id, visibility, account_id,
         booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid,
               '2025-10-05', -2000, 'USD', NULL, NULL, 'Own', 'USD out')
       RETURNING id`,
      [owner.workspaceId, usdAcc.scopeId, owner.userId, usdAcc.id],
    );
    const rightRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.transactions (
         workspace_id, scope_id, owner_user_id, visibility, account_id,
         booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid,
               '2025-10-05', 2000, 'USD', NULL, NULL, 'Own', 'USD in')
       RETURNING id`,
      [owner.workspaceId, usdSav.scopeId, owner.userId, usdSav.id],
    );
    await adminPool.query(
      `INSERT INTO public.transfer_pairs (
         workspace_id, scope_id, owner_user_id, visibility,
         left_transaction_id, right_transaction_id, status
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'confirmed')`,
      [
        owner.workspaceId,
        usdAcc.scopeId,
        owner.userId,
        leftRes.rows[0]!.id,
        rightRes.rows[0]!.id,
      ],
    );

    const errTransferRes = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2025-10-01&to=2025-11-01",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(errTransferRes.statusCode).toBe(422);
    expect(errTransferRes.json().code).toBe("MISSING_BASE_FX");
  });

  it("excludes confirmed internal transfers from uncategorized=true drill-down and filters by direction=inflow|outflow", async () => {
    const owner = await signUpUser("Uncat Drilldown Owner");
    const checking = await apiCreateAccount(owner, {
      name: "Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "10000",
      openingBalanceOn: "2025-01-01",
    });
    const savings = await apiCreateAccount(owner, {
      name: "Savings",
      kind: "savings",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });

    const ctx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };

    const rep = await withScope(
      ctx,
      async (tx) => {
        // Real uncategorized income: +7000n
        await post(
          tx,
          checking.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-11-03",
            amount: { minor: 7000n, currency: "PLN" },
            payee: "Bonus",
            title: "Uncategorized inflow",
          },
          plnIdentityQuote("2025-11-03"),
        );

        // Real uncategorized expense: -2500n
        await post(
          tx,
          checking.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-11-05",
            amount: { minor: -2500n, currency: "PLN" },
            payee: "CornerStore",
            title: "Uncategorized outflow",
          },
          plnIdentityQuote("2025-11-05"),
        );

        // Confirmed internal transfer (-5000n / +5000n, both category_id IS NULL)
        const outLeg = await post(
          tx,
          checking.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-11-08",
            amount: { minor: -5000n, currency: "PLN" },
            payee: "Own",
            title: "Transfer out",
          },
          plnIdentityQuote("2025-11-08"),
        );
        const inLeg = await post(
          tx,
          savings.id,
          {
            sourceId: null,
            occurred: null,
            booked: "2025-11-08",
            amount: { minor: 5000n, currency: "PLN" },
            payee: "Own",
            title: "Transfer in",
          },
          plnIdentityQuote("2025-11-08"),
        );
        await pair(tx, outLeg, inLeg);

        return report(tx, "all", "2025-11-01", "2025-12-01");
      },
      { pool: appPool },
    );

    const uncatIncGroup = rep.groups.find((g) => g.key === "income:uncategorized");
    const uncatExpGroup = rep.groups.find((g) => g.key === "expense:uncategorized");
    expect(uncatIncGroup?.drillDown).toEqual({
      view: "all",
      from: "2025-11-01",
      to: "2025-12-01",
      categoryId: null,
      uncategorized: true,
      direction: "inflow",
    });
    expect(uncatExpGroup?.drillDown).toEqual({
      view: "all",
      from: "2025-11-01",
      to: "2025-12-01",
      categoryId: null,
      uncategorized: true,
      direction: "outflow",
    });

    // uncategorized=true MUST exclude confirmed transfer legs (-5000 / +5000)
    const uncatAllRes = await app.inject({
      method: "GET",
      url: "/api/v1/transactions?view=all&from=2025-11-01&to=2025-12-01&uncategorized=true",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(uncatAllRes.statusCode).toBe(200);
    const uncatAllTxs = uncatAllRes.json().transactions as Array<{
      amountMinor: string;
      payee: string;
    }>;
    expect(uncatAllTxs).toHaveLength(2);
    expect(uncatAllTxs.map((t) => t.amountMinor).sort()).toEqual([
      "-2500",
      "7000",
    ]);

    // uncategorized=true&direction=outflow returns ONLY -2500 (no transfers, no +7000 inflow)
    const uncatOutRes = await app.inject({
      method: "GET",
      url: "/api/v1/transactions?view=all&from=2025-11-01&to=2025-12-01&uncategorized=true&direction=outflow",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(uncatOutRes.statusCode).toBe(200);
    const uncatOutTxs = uncatOutRes.json().transactions as Array<{
      amountMinor: string;
    }>;
    expect(uncatOutTxs).toHaveLength(1);
    expect(uncatOutTxs[0]!.amountMinor).toBe("-2500");

    // uncategorized=true&direction=inflow returns ONLY +7000 (no transfers, no -2500 outflow)
    const uncatInRes = await app.inject({
      method: "GET",
      url: "/api/v1/transactions?view=all&from=2025-11-01&to=2025-12-01&uncategorized=true&direction=inflow",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(uncatInRes.statusCode).toBe(200);
    const uncatInTxs = uncatInRes.json().transactions as Array<{
      amountMinor: string;
    }>;
    expect(uncatInTxs).toHaveLength(1);
    expect(uncatInTxs[0]!.amountMinor).toBe("7000");
  });

  it("returns null instead of throwing MoneyOverflowError on valid extreme bigint inputs in computeDeltaPercentBps and computeShareBps", () => {
    const pgBigIntMax = 9223372036854775807n;
    const pgBigIntMin = -9223372036854775808n;

    expect(computeDeltaPercentBps(1n, pgBigIntMax)).toBeNull();
    expect(computeDeltaPercentBps(-1n, pgBigIntMin)).toBeNull();
    expect(computeDeltaPercentBps(1n, pgBigIntMin)).toBeNull();
    expect(computeDeltaPercentBps(pgBigIntMax, pgBigIntMax)).toBe(0);
    expect(computeShareBps(pgBigIntMax, 1n)).toBeNull();
    expect(computeShareBps(pgBigIntMin, 1n)).toBeNull();
    expect(computeShareBps(pgBigIntMax, pgBigIntMax)).toBe(10000);
  });
});
