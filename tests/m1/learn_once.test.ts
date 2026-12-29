import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import type { BankRow } from "../../packages/core/src/ports.js";
import {
  classify,
  compileRuleRegex,
  learn,
  MAX_RULE_REGEX_LENGTH,
  previewLearn,
  type Rule,
  resolveTransactionCategory,
  validateRuleFilters,
} from "../../packages/core/src/rules.js";
import { ValidationError } from "../../packages/core/src/types.js";
import {
  getExpectedMigrationVersions,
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

function makeBankRow(overrides: Partial<BankRow> = {}): BankRow {
  return {
    sourceId: null,
    booked: "2025-02-10",
    occurred: "2025-02-10",
    amount: { minor: -4599n, currency: "PLN" },
    payee: "Biedronka Sp. z o.o.",
    title: "Zakupy spożywcze #42",
    ...overrides,
  };
}

describe("M1-13 · Pure RE2 rule classification, AND filters, ordering, manual precedence & 422 validation", () => {
  const accA = "11111111-1111-4111-8111-111111111111";
  const accB = "22222222-2222-4222-8222-222222222222";
  const catFood = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const catDining = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const catManual = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const catIncome = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

  it("evaluates AND-combined payee, title, account, bigint amount bounds, and RE2 regex deterministically by (priority ASC, id ASC)", () => {
    const row = makeBankRow({
      payee: "  ŻABKA — Łódź  ",
      title: "Płatność kartą #7712",
      amount: { minor: -2500n, currency: "PLN" },
    });

    const rules: Rule[] = [
      // Lower priority (200) broader rule
      {
        id: "00000000-0000-4000-8000-000000000001",
        priority: 200,
        filters: { payee: "zabka" },
        category: catDining,
      },
      // Same priority (100), higher UUID -> must lose tie-breaker against lower UUID
      {
        id: "00000000-0000-4000-8000-000000000009",
        priority: 100,
        filters: { payee: "Żabka" },
        category: catDining,
      },
      // Disabled higher-priority rule -> must be skipped
      {
        id: "00000000-0000-4000-8000-000000000000",
        priority: 10,
        enabled: false,
        filters: { payee: "zabka" },
        category: catIncome,
      },
      // Priority 50 but accountId does not match accA -> AND fails
      {
        id: "00000000-0000-4000-8000-000000000002",
        priority: 50,
        filters: { payee: "zabka", accountId: accB },
        category: catIncome,
      },
      // Priority 60 but amount out of range (-2500n is NOT >= -2000n) -> AND fails
      {
        id: "00000000-0000-4000-8000-000000000003",
        priority: 60,
        filters: {
          payee: "zabka",
          minAmountMinor: -2000n,
          maxAmountMinor: -100n,
        },
        category: catIncome,
      },
      // Priority 100, lower UUID, ALL AND conditions match (payee + title + account + bigint bounds + RE2 regex)
      {
        id: "00000000-0000-4000-8000-000000000004",
        priority: 100,
        filters: {
          payee: "zabka lodz",
          title: "platnosc karta",
          accountId: accA,
          minAmountMinor: -5000n,
          maxAmountMinor: -2500n,
          regex: "kartą\\s+#\\d{4}$",
          regexField: "title",
        },
        category: catFood,
      },
    ];

    expect(classify(row, accA, rules)).toBe(catFood);

    // Unmatched row returns null cleanly (leaving null for M2 AI suggestions)
    const unknownRow = makeBankRow({
      payee: "Unknown Boutique",
      title: "Receipt 999",
      amount: { minor: -9900n, currency: "PLN" },
    });
    expect(classify(unknownRow, accA, rules)).toBeNull();

    // Positive income range check
    const salaryRule: Rule = {
      id: "00000000-0000-4000-8000-000000000010",
      priority: 10,
      filters: {
        payee: "Acme Corp",
        minAmountMinor: 100_000n,
        maxAmountMinor: 10_000_000n,
      },
      category: catIncome,
    };
    expect(
      classify(
        makeBankRow({
          payee: "ACME CORP SP Z O O",
          amount: { minor: 850_000n, currency: "PLN" },
        }),
        accA,
        [salaryRule],
      ),
    ).toBe(catIncome);
  });

  it("manual category assignment ALWAYS wins over matching rules", () => {
    const rules: Rule[] = [
      {
        id: "00000000-0000-4000-8000-000000000001",
        priority: 1,
        filters: { payee: "Biedronka" },
        category: catFood,
      },
    ];
    const row = makeBankRow({ payee: "Biedronka" });

    expect(classify(row, accA, rules)).toBe(catFood);
    expect(resolveTransactionCategory(catManual, row, accA, rules)).toBe(
      catManual,
    );
    expect(resolveTransactionCategory(null, row, accA, rules)).toBe(catFood);
    expect(resolveTransactionCategory(undefined, row, accA, rules)).toBe(
      catFood,
    );
  });

  it("enforces RE2 linear-time engine and rejects lookarounds, backreferences, syntax errors, and >256 chars with 422 ValidationError", () => {
    expect(MAX_RULE_REGEX_LENGTH).toBe(256);

    // Boundary: exact 256 chars compiles
    const maxLenPattern = "a".repeat(256);
    expect(compileRuleRegex(maxLenPattern).test(maxLenPattern)).toBe(true);

    // Linear-time ReDoS immunity check
    const redos = compileRuleRegex("(a+)+$");
    const started = performance.now();
    expect(redos.test(`${"a".repeat(5000)}!`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);

    const invalidPatterns = [
      "(?=biedronka)",
      "(?!biedronka)",
      "(?<=sklep)biedronka",
      "(a)\\1",
      "[unclosed",
      "a".repeat(257),
      "",
    ];

    for (const pattern of invalidPatterns) {
      let caught: unknown;
      try {
        validateRuleFilters({ regex: pattern });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      expect((caught as ValidationError).statusCode).toBe(422);
      expect((caught as ValidationError).code).toBe("INVALID_RULE_REGEX");
    }

    // Invalid amount range (min > max) -> 422
    expect(() =>
      validateRuleFilters({
        minAmountMinor: -100n,
        maxAmountMinor: -500n,
      }),
    ).toThrow(ValidationError);
  });
});

describe("M1-13 · Learn-once, 2-level categories, N:M tags, RE2 validation & RLS (PG 18.7 + API)", () => {
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let keyring: ReturnType<typeof createKeyring>;

  const baseUrl = "http://localhost:3000";

  async function signUpUser(name: string): Promise<{
    userId: string;
    workspaceId: string;
    jar: Map<string, string>;
    csrfToken: string;
  }> {
    const email = `rules-${crypto.randomBytes(6).toString("hex")}@tresorium.test`;
    const password = `RulesTest!-${crypto.randomBytes(8).toString("hex")}`;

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

  async function apiReq(
    user: { jar: Map<string, string>; csrfToken: string },
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    url: string,
    payload?: Record<string, unknown>,
    options: {
      idempotencyKey?: string;
      omitIdempotencyKey?: boolean;
      extraHeaders?: Record<string, string>;
    } = {},
  ) {
    const headers: Record<string, string> = {
      origin: baseUrl,
      cookie: toCookieHeader(user.jar),
      ...options.extraHeaders,
    };
    if (method !== "GET") {
      headers["x-csrf-token"] = user.csrfToken;
      if (!options.omitIdempotencyKey) {
        headers["idempotency-key"] =
          options.idempotencyKey ?? `key-${crypto.randomUUID()}`;
      }
    }
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
    }
    return app.inject({
      method,
      url,
      headers,
      ...(payload !== undefined ? { payload } : {}),
    });
  }

  async function countWorkspaceRules(workspaceId: string): Promise<number> {
    const res = await adminPool.query<{ cnt: string }>(
      "SELECT count(*)::text AS cnt FROM public.rules WHERE workspace_id = $1::uuid",
      [workspaceId],
    );
    return Number.parseInt(res.rows[0]!.cnt, 10);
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
      verifyMigrations: false,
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
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("learn_once: Biedronka -> Jedzenie without confirmation creates 0 rules; preview shows hits without overwriting; two confirm clicks yield ruleCount === 1; manual assignment wins; unmatched stays null", async () => {
    const owner = await signUpUser("Owner Learn");

    // Create shared account
    const accRes = await apiReq(owner, "POST", "/api/v1/accounts", {
      name: "Konto ROR",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "100000",
      openingBalanceOn: "2025-01-01",
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    // Create categories: Jedzenie, Zakupy spożywcze (child of Jedzenie), Dom
    const jedzenieRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Jedzenie",
      kind: "expense",
      visibility: "shared",
    });
    expect(jedzenieRes.statusCode).toBe(201);
    const jedzenieId = (jedzenieRes.json() as { category: { id: string } })
      .category.id;

    const groceriesRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Zakupy spożywcze",
      kind: "expense",
      visibility: "shared",
      parentCategoryId: jedzenieId,
    });
    expect(groceriesRes.statusCode).toBe(201);
    const groceriesId = (groceriesRes.json() as { category: { id: string } })
      .category.id;

    const domRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Dom",
      kind: "expense",
      visibility: "shared",
    });
    expect(domRes.statusCode).toBe(201);
    const domId = (domRes.json() as { category: { id: string } }).category.id;

    // Post 3 uncategorized Biedronka transactions, 1 manually categorized Biedronka (Dom), and 1 unrelated transaction
    const createTx = async (
      payee: string,
      title: string,
      amountMinor: string,
      categoryId?: string | null,
    ) => {
      const res = await apiReq(owner, "POST", "/api/v1/transactions", {
        accountId,
        bookedOn: "2025-02-01",
        amountMinor,
        payee,
        title,
        ...(categoryId !== undefined ? { categoryId } : {}),
      });
      expect(res.statusCode).toBe(201);
      return (
        res.json() as {
          transaction: {
            id: string;
            revision: string;
            categoryId: string | null;
          };
        }
      ).transaction;
    };

    const txBiedronka1 = await createTx("Biedronka", "Zakupy 1", "-4500");
    const txBiedronka2 = await createTx(
      "BIEDRONKA 4021",
      "Zakupy 2",
      "-3200",
    );
    const txBiedronka3 = await createTx("Biedronka", "Zakupy 3", "-1800");
    const txBiedronkaManualDom = await createTx(
      "Biedronka",
      "Środki czystości",
      "-6000",
      domId,
    );
    const txPkp = await createTx("PKP Intercity", "Bilet", "-12000");

    expect(txBiedronka1.categoryId).toBeNull();
    expect(txBiedronka2.categoryId).toBeNull();
    expect(txBiedronka3.categoryId).toBeNull();
    expect(txBiedronkaManualDom.categoryId).toBe(domId);
    expect(txPkp.categoryId).toBeNull();

    // 1. Change Biedronka -> Jedzenie via PATCH WITHOUT confirming rule -> MUST create 0 rules!
    const patchRes = await apiReq(
      owner,
      "PATCH",
      `/api/v1/transactions/${txBiedronka1.id}`,
      {
        revision: txBiedronka1.revision,
        categoryId: jedzenieId,
      },
    );
    expect(patchRes.statusCode).toBe(200);
    expect(
      (patchRes.json() as { transaction: { categoryId: string | null } })
        .transaction.categoryId,
    ).toBe(jedzenieId);

    expect(await countWorkspaceRules(owner.workspaceId)).toBe(0);

    // 2. Preview learn -> accurate hit count, action = "create", STILL 0 rules, NO mass overwrite
    const previewRes = await apiReq(
      owner,
      "POST",
      "/api/v1/rules/learn/preview",
      {
        transactionId: txBiedronka1.id,
        categoryId: jedzenieId,
      },
      { omitIdempotencyKey: true },
    );
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as {
      preview: {
        matchingTransactionCount: number;
        uncategorizedMatchingCount: number;
        action: "create" | "update";
        existingRuleId: string | null;
        filters: { payee?: string | null };
      };
    };
    expect(previewBody.preview.action).toBe("create");
    expect(previewBody.preview.existingRuleId).toBeNull();
    expect(previewBody.preview.filters.payee).toBe("Biedronka");
    expect(previewBody.preview.matchingTransactionCount).toBe(4);
    expect(previewBody.preview.uncategorizedMatchingCount).toBe(2);
    expect(await countWorkspaceRules(owner.workspaceId)).toBe(0);

    // 3. Click confirm TWICE (two distinct Idempotency-Keys!) -> expect(ruleCount).toBe(1)
    const confirm1 = await apiReq(owner, "POST", "/api/v1/rules/learn", {
      transactionId: txBiedronka1.id,
      categoryId: jedzenieId,
    });
    expect(confirm1.statusCode).toBe(201);
    const learnedRule1 = (
      confirm1.json() as {
        rule: { id: string; categoryId: string; sourceFingerprint: string | null };
        action: string;
      }
    );
    expect(learnedRule1.action).toBe("created");
    expect(learnedRule1.rule.categoryId).toBe(jedzenieId);
    expect(learnedRule1.rule.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);

    const confirm2 = await apiReq(owner, "POST", "/api/v1/rules/learn", {
      transactionId: txBiedronka1.id,
      categoryId: jedzenieId,
    });
    expect(confirm2.statusCode).toBe(200);
    const learnedRule2 = (
      confirm2.json() as { rule: { id: string }; action: string }
    );
    expect(learnedRule2.rule.id).toBe(learnedRule1.rule.id);
    expect(learnedRule2.action).toBe("unchanged");

    let ruleCount = await countWorkspaceRules(owner.workspaceId);
    expect(ruleCount).toBe(1);

    // Also test direct core learn() double invocation in DB transaction
    await withScope(
      { workspace_id: owner.workspaceId, user_id: owner.userId, role: "owner" },
      async (tx) => {
        const prev = await previewLearn(tx, txBiedronka1.id, jedzenieId);
        expect(prev.action).toBe("update");
        expect(prev.existingRuleId).toBe(learnedRule1.rule.id);
        const idA = await learn(tx, txBiedronka1.id, jedzenieId);
        const idB = await learn(tx, txBiedronka1.id, jedzenieId);
        expect(idA).toBe(learnedRule1.rule.id);
        expect(idB).toBe(learnedRule1.rule.id);
      },
      { pool: appPool },
    );
    ruleCount = await countWorkspaceRules(owner.workspaceId);
    expect(ruleCount).toBe(1);

    // 4. Confirm NO mass overwrite of past transactions!
    const listAfterLearn = await apiReq(
      owner,
      "GET",
      "/api/v1/transactions?limit=20",
    );
    expect(listAfterLearn.statusCode).toBe(200);
    const txById = new Map(
      (
        listAfterLearn.json() as {
          transactions: Array<{ id: string; categoryId: string | null }>;
        }
      ).transactions.map((t) => [t.id, t]),
    );
    expect(txById.get(txBiedronka1.id)?.categoryId).toBe(jedzenieId);
    expect(txById.get(txBiedronka2.id)?.categoryId).toBeNull();
    expect(txById.get(txBiedronka3.id)?.categoryId).toBeNull();
    expect(txById.get(txBiedronkaManualDom.id)?.categoryId).toBe(domId);
    expect(txById.get(txPkp.id)?.categoryId).toBeNull();

    // 5. Subsequent learn with updated category updates the SAME rule -> ruleCount remains 1
    const previewUpdate = await apiReq(
      owner,
      "POST",
      "/api/v1/rules/learn/preview",
      {
        transactionId: txBiedronka1.id,
        categoryId: groceriesId,
      },
      { omitIdempotencyKey: true },
    );
    expect(previewUpdate.statusCode).toBe(200);
    expect(
      (previewUpdate.json() as { preview: { action: string } }).preview.action,
    ).toBe("update");

    const confirmUpdate = await apiReq(owner, "POST", "/api/v1/rules/learn", {
      transactionId: txBiedronka1.id,
      categoryId: groceriesId,
    });
    expect(confirmUpdate.statusCode).toBe(200);
    const updatedRule = (
      confirmUpdate.json() as {
        rule: { id: string; categoryId: string };
        action: string;
      }
    );
    expect(updatedRule.rule.id).toBe(learnedRule1.rule.id);
    expect(updatedRule.rule.categoryId).toBe(groceriesId);
    expect(updatedRule.action).toBe("updated");
    expect(await countWorkspaceRules(owner.workspaceId)).toBe(1);

    // 6. Auto-classification vs manual override vs unmatched null (M2 AI hook)
    const txAutoClassified = await createTx("Biedronka #99", "Chleb", "-1299");
    expect(txAutoClassified.categoryId).toBe(groceriesId);

    // Manual assignment ALWAYS wins even when Biedronka rule matches!
    const txManualOverride = await createTx(
      "Biedronka #99",
      "Żarówki LED",
      "-3999",
      domId,
    );
    expect(txManualOverride.categoryId).toBe(domId);

    // Unmatched vendor stays null (reserved for M2 AI suggestions)
    const txUnmatched = await createTx("Księgarnia Alfa", "Książka", "-5500");
    expect(txUnmatched.categoryId).toBeNull();

    // Reconcile bank import also applies rules automatically & leaves unmatched as null
    const recRes = await apiReq(owner, "POST", "/api/v1/reconcile", {
      accountId,
      rows: [
        {
          sourceId: "bank-biedronka-1",
          bookedOn: "2025-02-12",
          amountMinor: "-2750",
          currency: "PLN",
          payee: "BIEDRONKA WARSZAWA",
          title: "Płatność kartą",
        },
        {
          sourceId: "bank-unknown-1",
          bookedOn: "2025-02-12",
          amountMinor: "-8900",
          currency: "PLN",
          payee: "Nieznany Sklep 123",
          title: "Przelew",
        },
      ],
    });
    expect(recRes.statusCode).toBe(200);
    const recBody = recRes.json() as { postedIds: string[] };
    expect(recBody.postedIds).toHaveLength(2);

    const recList = await apiReq(
      owner,
      "GET",
      "/api/v1/transactions?limit=20",
    );
    const recTxById = new Map(
      (
        recList.json() as {
          transactions: Array<{ id: string; categoryId: string | null }>;
        }
      ).transactions.map((t) => [t.id, t]),
    );
    expect(recTxById.get(recBody.postedIds[0]!)?.categoryId).toBe(groceriesId);
    expect(recTxById.get(recBody.postedIds[1]!)?.categoryId).toBeNull();
  });

  it("enforces 2-level category hierarchy, RE2 regex 422 validation, deterministic rule ordering, and N:M tags CRUD", async () => {
    const owner = await signUpUser("Owner Hierarchy");

    const accRes = await apiReq(owner, "POST", "/api/v1/accounts", {
      name: "Konto Główne",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    // 1. Two-level category hierarchy
    const rootExpenseRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Transport",
      kind: "expense",
      visibility: "shared",
    });
    expect(rootExpenseRes.statusCode).toBe(201);
    const rootExpense = (
      rootExpenseRes.json() as { category: { id: string; revision: string } }
    ).category;

    const rootOtherRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Dom i ogród",
      kind: "expense",
      visibility: "shared",
    });
    expect(rootOtherRes.statusCode).toBe(201);
    const rootOther = (
      rootOtherRes.json() as { category: { id: string; revision: string } }
    ).category;

    const childRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Paliwo",
      kind: "expense",
      visibility: "shared",
      parentCategoryId: rootExpense.id,
    });
    expect(childRes.statusCode).toBe(201);
    const child = (
      childRes.json() as { category: { id: string; revision: string } }
    ).category;

    // 3rd level grandchild MUST fail with 422 CATEGORY_MAX_DEPTH
    const grandchildRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Benzyna 95",
      kind: "expense",
      visibility: "shared",
      parentCategoryId: child.id,
    });
    expect(grandchildRes.statusCode).toBe(422);
    expect((grandchildRes.json() as { code: string }).code).toBe(
      "CATEGORY_MAX_DEPTH",
    );

    // Reparenting root-with-children under another root MUST fail with 422 CATEGORY_MAX_DEPTH
    const reparentRootRes = await apiReq(
      owner,
      "PATCH",
      `/api/v1/categories/${rootExpense.id}`,
      {
        revision: rootExpense.revision,
        parentCategoryId: rootOther.id,
      },
    );
    expect(reparentRootRes.statusCode).toBe(422);
    expect((reparentRootRes.json() as { code: string }).code).toBe(
      "CATEGORY_MAX_DEPTH",
    );

    // Mismatched kind (income child under expense parent) -> 422 CATEGORY_KIND_MISMATCH
    const mismatchKindRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Zwrot paliwa",
      kind: "income",
      visibility: "shared",
      parentCategoryId: rootExpense.id,
    });
    expect(mismatchKindRes.statusCode).toBe(422);
    expect((mismatchKindRes.json() as { code: string }).code).toBe(
      "CATEGORY_KIND_MISMATCH",
    );

    // Archive rootOther, then reject child under archived parent -> 422 CATEGORY_ARCHIVED
    const archiveRes = await apiReq(
      owner,
      "PATCH",
      `/api/v1/categories/${rootOther.id}`,
      {
        revision: rootOther.revision,
        archived: true,
      },
    );
    expect(archiveRes.statusCode).toBe(200);
    expect(
      (archiveRes.json() as { category: { archivedAt: string | null } }).category
        .archivedAt,
    ).not.toBeNull();

    // Stale revision on PATCH category -> 409
    const staleCatRes = await apiReq(
      owner,
      "PATCH",
      `/api/v1/categories/${rootOther.id}`,
      {
        revision: rootOther.revision,
        name: "Stale rename",
      },
    );
    expect(staleCatRes.statusCode).toBe(409);

    const underArchivedRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Meble",
      kind: "expense",
      visibility: "shared",
      parentCategoryId: rootOther.id,
    });
    expect(underArchivedRes.statusCode).toBe(422);
    expect((underArchivedRes.json() as { code: string }).code).toBe(
      "CATEGORY_ARCHIVED",
    );

    // 2. Rules API & HTTP 422 for unsupported RE2 regex and >256 chars
    for (const badRegex of ["(?=orlen)", "(?<=a)b", "(a)\\1", "a".repeat(257)]) {
      const badRuleRes = await apiReq(owner, "POST", "/api/v1/rules", {
        name: "Bad Regex Rule",
        priority: 50,
        categoryId: child.id,
        visibility: "shared",
        filters: {
          regex: badRegex,
        },
      });
      expect(badRuleRes.statusCode).toBe(422);
    }

    // Valid rules with priorities and RE2 regex
    const ruleLowPrio = await apiReq(owner, "POST", "/api/v1/rules", {
      name: "Orlen fallback",
      priority: 200,
      categoryId: rootExpense.id,
      visibility: "shared",
      filters: {
        payee: "Orlen",
      },
    });
    expect(ruleLowPrio.statusCode).toBe(201);

    const ruleHighPrio = await apiReq(owner, "POST", "/api/v1/rules", {
      name: "Orlen fuel regex",
      priority: 50,
      categoryId: child.id,
      visibility: "shared",
      filters: {
        payee: "Orlen",
        accountId,
        minAmountMinor: "-50000",
        maxAmountMinor: "-1000",
        regex: "^orlen\\s+stacja\\s+#\\d+$",
        regexField: "payee",
      },
    });
    expect(ruleHighPrio.statusCode).toBe(201);
    const highRule = (
      ruleHighPrio.json() as { rule: { id: string; revision: string } }
    ).rule;

    // GET /api/v1/rules returns strictly sorted by (priority ASC, id ASC)
    const rulesListRes = await apiReq(owner, "GET", "/api/v1/rules");
    expect(rulesListRes.statusCode).toBe(200);
    const listedRules = (
      rulesListRes.json() as { rules: Array<{ id: string; priority: number }> }
    ).rules;
    expect(listedRules.map((r) => r.priority)).toEqual([50, 200]);

    // PATCH rule with bad RE2 regex -> 422
    const patchBadRegex = await apiReq(
      owner,
      "PATCH",
      `/api/v1/rules/${highRule.id}`,
      {
        revision: highRule.revision,
        filters: { regex: "(?!invalid)" },
      },
    );
    expect(patchBadRegex.statusCode).toBe(422);

    // DELETE rule -> 204
    const delRule = await apiReq(owner, "DELETE", `/api/v1/rules/${highRule.id}`);
    expect(delRule.statusCode).toBe(204);

    // 3. N:M Tags CRUD & transaction assignment
    const tag1Res = await apiReq(owner, "POST", "/api/v1/tags", {
      name: "Wakacje",
      color: "emerald",
      visibility: "shared",
    });
    expect(tag1Res.statusCode).toBe(201);
    const tag1 = (tag1Res.json() as { tag: { id: string; revision: string } })
      .tag;

    // Case-insensitive duplicate tag in same scope -> 409 TAG_ALREADY_EXISTS
    const dupTagRes = await apiReq(owner, "POST", "/api/v1/tags", {
      name: "  wakacje ",
      color: "sky",
      visibility: "shared",
    });
    expect(dupTagRes.statusCode).toBe(409);
    expect((dupTagRes.json() as { code: string }).code).toBe(
      "TAG_ALREADY_EXISTS",
    );

    const tag2Res = await apiReq(owner, "POST", "/api/v1/tags", {
      name: "Podatek",
      color: "amber",
      visibility: "shared",
    });
    expect(tag2Res.statusCode).toBe(201);
    const tag2 = (tag2Res.json() as { tag: { id: string } }).tag;

    // Create 2 transactions and attach tags N:M
    const tx1Res = await apiReq(owner, "POST", "/api/v1/transactions", {
      accountId,
      bookedOn: "2025-02-05",
      amountMinor: "-15000",
      payee: "Hotel",
      title: "Nocleg",
    });
    expect(tx1Res.statusCode).toBe(201);
    const tx1Id = (tx1Res.json() as { transaction: { id: string } }).transaction
      .id;

    const tx2Res = await apiReq(owner, "POST", "/api/v1/transactions", {
      accountId,
      bookedOn: "2025-02-06",
      amountMinor: "-8000",
      payee: "Restauracja",
      title: "Obiad",
    });
    expect(tx2Res.statusCode).toBe(201);
    const tx2Id = (tx2Res.json() as { transaction: { id: string } }).transaction
      .id;

    // Attach BOTH tag1 & tag2 to tx1, and tag1 to tx2 (N:M)
    const setTx1Tags = await apiReq(
      owner,
      "PUT",
      `/api/v1/transactions/${tx1Id}/tags`,
      { tagIds: [tag1.id, tag2.id] },
    );
    expect(setTx1Tags.statusCode).toBe(200);
    expect(
      (
        setTx1Tags.json() as {
          transaction: { tags: Array<{ id: string; name: string }> };
        }
      ).transaction.tags
        .map((t) => t.id)
        .sort(),
    ).toEqual([tag1.id, tag2.id].sort());

    const setTx2Tags = await apiReq(
      owner,
      "PUT",
      `/api/v1/transactions/${tx2Id}/tags`,
      { tagIds: [tag1.id] },
    );
    expect(setTx2Tags.statusCode).toBe(200);

    // Filter GET /api/v1/transactions?tagId=...
    const byTag2 = await apiReq(
      owner,
      "GET",
      `/api/v1/transactions?tagId=${tag2.id}`,
    );
    expect(byTag2.statusCode).toBe(200);
    expect(
      (byTag2.json() as { transactions: Array<{ id: string }> }).transactions.map(
        (t) => t.id,
      ),
    ).toEqual([tx1Id]);

    // Update tag1 name & color
    const patchTag1 = await apiReq(owner, "PATCH", `/api/v1/tags/${tag1.id}`, {
      revision: tag1.revision,
      name: "Urlop 2025",
      color: "sky",
    });
    expect(patchTag1.statusCode).toBe(200);

    // Delete tag1 -> cleans up public.transaction_tags join rows and succeeds 204
    const delTag1 = await apiReq(owner, "DELETE", `/api/v1/tags/${tag1.id}`);
    expect(delTag1.statusCode).toBe(204);

    // Verify tx1 still has tag2 only
    const listAfterTagDel = await apiReq(owner, "GET", "/api/v1/transactions");
    const tx1After = (
      listAfterTagDel.json() as {
        transactions: Array<{ id: string; tags: Array<{ id: string }> }>;
      }
    ).transactions.find((t) => t.id === tx1Id);
    expect(tx1After?.tags.map((t) => t.id)).toEqual([tag2.id]);
  });

  it("enforces strict cross-scope RLS isolation (404 across scopes) and viewer 403 RBAC on categories, tags, rules, and learn", async () => {
    const owner = await signUpUser("Owner RLS");
    const member = await signUpUser("Member RLS");
    const viewer = await signUpUser("Viewer RLS");

    // Add member & viewer to owner's workspace with personal private scopes
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'member', 'active'),
              ($1::uuid, $3::uuid, 'viewer', 'active')`,
      [owner.workspaceId, member.userId, viewer.userId],
    );
    await adminPool.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'private'),
              ($1::uuid, $3::uuid, 'private')
       ON CONFLICT DO NOTHING`,
      [owner.workspaceId, member.userId, viewer.userId],
    );

    const wsHeader = { "x-workspace-id": owner.workspaceId };

    // Shared resources created by owner
    const sharedAccRes = await apiReq(
      owner,
      "POST",
      "/api/v1/accounts",
      {
        name: "Shared Account",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "0",
        openingBalanceOn: "2025-01-01",
      },
      { extraHeaders: wsHeader },
    );
    expect(sharedAccRes.statusCode).toBe(201);
    const sharedAccId = (sharedAccRes.json() as { account: { id: string } })
      .account.id;

    const sharedCatRes = await apiReq(
      owner,
      "POST",
      "/api/v1/categories",
      { name: "Shared Food", kind: "expense", visibility: "shared" },
      { extraHeaders: wsHeader },
    );
    expect(sharedCatRes.statusCode).toBe(201);
    const sharedCatId = (sharedCatRes.json() as { category: { id: string } })
      .category.id;

    const sharedTxRes = await apiReq(
      owner,
      "POST",
      "/api/v1/transactions",
      {
        accountId: sharedAccId,
        bookedOn: "2025-02-01",
        amountMinor: "-2000",
        payee: "Lidl",
        title: "Zakupy",
      },
      { extraHeaders: wsHeader },
    );
    expect(sharedTxRes.statusCode).toBe(201);
    const sharedTxId = (sharedTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    // Member private resources
    const privAccRes = await apiReq(
      member,
      "POST",
      "/api/v1/accounts",
      {
        name: "Member Private Acc",
        kind: "cash",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "0",
        openingBalanceOn: "2025-01-01",
      },
      { extraHeaders: wsHeader },
    );
    expect(privAccRes.statusCode).toBe(201);
    const privAccId = (privAccRes.json() as { account: { id: string } }).account
      .id;

    const privCatRes = await apiReq(
      member,
      "POST",
      "/api/v1/categories",
      { name: "Member Secret Cat", kind: "expense", visibility: "private" },
      { extraHeaders: wsHeader },
    );
    expect(privCatRes.statusCode).toBe(201);
    const privCat = (
      privCatRes.json() as { category: { id: string; revision: string } }
    ).category;

    const privTagRes = await apiReq(
      member,
      "POST",
      "/api/v1/tags",
      { name: "Member Secret Tag", color: "rose", visibility: "private" },
      { extraHeaders: wsHeader },
    );
    expect(privTagRes.statusCode).toBe(201);
    const privTag = (privTagRes.json() as { tag: { id: string; revision: string } })
      .tag;

    const privRuleRes = await apiReq(
      member,
      "POST",
      "/api/v1/rules",
      {
        name: "Member Secret Rule",
        priority: 10,
        categoryId: privCat.id,
        visibility: "private",
        filters: { payee: "SecretShop" },
      },
      { extraHeaders: wsHeader },
    );
    expect(privRuleRes.statusCode).toBe(201);
    const privRule = (
      privRuleRes.json() as { rule: { id: string; revision: string } }
    ).rule;

    const privTxRes = await apiReq(
      member,
      "POST",
      "/api/v1/transactions",
      {
        accountId: privAccId,
        bookedOn: "2025-02-01",
        amountMinor: "-1500",
        payee: "Private Vendor",
        title: "Gift",
      },
      { extraHeaders: wsHeader },
    );
    expect(privTxRes.statusCode).toBe(201);
    const privTxId = (privTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    // Cross-scope parent category (member trying to nest private child under shared parent) -> 404
    const crossScopeParentRes = await apiReq(
      member,
      "POST",
      "/api/v1/categories",
      {
        name: "Cross Scope Child",
        kind: "expense",
        visibility: "private",
        parentCategoryId: sharedCatId,
      },
      { extraHeaders: wsHeader },
    );
    expect(crossScopeParentRes.statusCode).toBe(404);

    // Cross-scope tag attachment (member attaching private tag to shared transaction) -> 404
    const crossScopeTagRes = await apiReq(
      member,
      "PUT",
      `/api/v1/transactions/${sharedTxId}/tags`,
      { tagIds: [privTag.id] },
      { extraHeaders: wsHeader },
    );
    expect(crossScopeTagRes.statusCode).toBe(404);

    // Owner CANNOT see or mutate Member's private category, tag, rule, or learn from member's private tx (404)
    expect(
      (
        await apiReq(
          owner,
          "PATCH",
          `/api/v1/categories/${privCat.id}`,
          { revision: privCat.revision, name: "Hijack" },
          { extraHeaders: wsHeader },
        )
      ).statusCode,
    ).toBe(404);

    expect(
      (
        await apiReq(
          owner,
          "DELETE",
          `/api/v1/tags/${privTag.id}`,
          undefined,
          { extraHeaders: wsHeader },
        )
      ).statusCode,
    ).toBe(404);

    expect(
      (
        await apiReq(
          owner,
          "DELETE",
          `/api/v1/rules/${privRule.id}`,
          undefined,
          { extraHeaders: wsHeader },
        )
      ).statusCode,
    ).toBe(404);

    expect(
      (
        await apiReq(
          owner,
          "POST",
          "/api/v1/rules/learn/preview",
          { transactionId: privTxId, categoryId: sharedCatId },
          { omitIdempotencyKey: true, extraHeaders: wsHeader },
        )
      ).statusCode,
    ).toBe(404);

    expect(
      (
        await apiReq(
          owner,
          "POST",
          "/api/v1/rules/learn",
          { transactionId: privTxId, categoryId: sharedCatId },
          { extraHeaders: wsHeader },
        )
      ).statusCode,
    ).toBe(404);

    // Owner GET lists never leak member private tag/rule
    const ownerTagsRes = await apiReq(owner, "GET", "/api/v1/tags", undefined, {
      extraHeaders: wsHeader,
    });
    expect(ownerTagsRes.statusCode).toBe(200);
    expect(
      (ownerTagsRes.json() as { tags: Array<{ id: string }> }).tags.map(
        (t) => t.id,
      ),
    ).not.toContain(privTag.id);

    const ownerRulesRes = await apiReq(owner, "GET", "/api/v1/rules", undefined, {
      extraHeaders: wsHeader,
    });
    expect(ownerRulesRes.statusCode).toBe(200);
    expect(
      (ownerRulesRes.json() as { rules: Array<{ id: string }> }).rules.map(
        (r) => r.id,
      ),
    ).not.toContain(privRule.id);

    // Viewer CAN read shared tags & rules (200), CANNOT write (403)
    expect(
      (
        await apiReq(viewer, "GET", "/api/v1/tags", undefined, {
          extraHeaders: wsHeader,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await apiReq(viewer, "GET", "/api/v1/rules", undefined, {
          extraHeaders: wsHeader,
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await apiReq(
          viewer,
          "POST",
          "/api/v1/tags",
          { name: "Blocked Tag" },
          { extraHeaders: wsHeader },
        )
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await apiReq(
          viewer,
          "POST",
          "/api/v1/rules",
          {
            name: "Blocked Rule",
            categoryId: sharedCatId,
            filters: { payee: "Lidl" },
          },
          { extraHeaders: wsHeader },
        )
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await apiReq(
          viewer,
          "POST",
          "/api/v1/rules/learn/preview",
          { transactionId: sharedTxId, categoryId: sharedCatId },
          { omitIdempotencyKey: true, extraHeaders: wsHeader },
        )
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await apiReq(
          viewer,
          "POST",
          "/api/v1/rules/learn",
          { transactionId: sharedTxId, categoryId: sharedCatId },
          { extraHeaders: wsHeader },
        )
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await apiReq(
          viewer,
          "PUT",
          `/api/v1/transactions/${sharedTxId}/tags`,
          { tagIds: [] },
          { extraHeaders: wsHeader },
        )
      ).statusCode,
    ).toBe(403);
  });

  it("handles concurrent learn double-clicks, title-only learn fallback, voided tx tagging 409, archived rule target resilience, and empty filter 422", async () => {
    const owner = await signUpUser("Owner EdgeCases");

    const accRes = await apiReq(owner, "POST", "/api/v1/accounts", {
      name: "Edge Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    const catRentRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Czynsz",
      kind: "expense",
      visibility: "shared",
    });
    expect(catRentRes.statusCode).toBe(201);
    const catRent = (
      catRentRes.json() as { category: { id: string; revision: string } }
    ).category;

    // 1. Title-only learn fallback + concurrent double-click race via Promise.all
    const txTitleOnlyRes = await apiReq(owner, "POST", "/api/v1/transactions", {
      accountId,
      bookedOn: "2025-02-01",
      amountMinor: "-250000",
      payee: "",
      title: "Czynsz mieszkanie luty",
    });
    expect(txTitleOnlyRes.statusCode).toBe(201);
    const txTitleOnlyId = (
      txTitleOnlyRes.json() as { transaction: { id: string } }
    ).transaction.id;

    const [raceA, raceB] = await Promise.all([
      apiReq(owner, "POST", "/api/v1/rules/learn", {
        transactionId: txTitleOnlyId,
        categoryId: catRent.id,
      }),
      apiReq(owner, "POST", "/api/v1/rules/learn", {
        transactionId: txTitleOnlyId,
        categoryId: catRent.id,
      }),
    ]);
    expect([200, 201]).toContain(raceA.statusCode);
    expect([200, 201]).toContain(raceB.statusCode);
    const idA = (raceA.json() as { rule: { id: string } }).rule.id;
    const idB = (raceB.json() as { rule: { id: string } }).rule.id;
    expect(idA).toBe(idB);
    expect(await countWorkspaceRules(owner.workspaceId)).toBe(1);

    // 2. Empty payee AND empty title -> 422 LEARN_MISSING_MATCH_TEXT
    const txBlankRes = await apiReq(owner, "POST", "/api/v1/transactions", {
      accountId,
      bookedOn: "2025-02-02",
      amountMinor: "-100",
      payee: "",
      title: "",
    });
    expect(txBlankRes.statusCode).toBe(201);
    const txBlank = (
      txBlankRes.json() as { transaction: { id: string; revision: string } }
    ).transaction;

    const learnBlankRes = await apiReq(owner, "POST", "/api/v1/rules/learn", {
      transactionId: txBlank.id,
      categoryId: catRent.id,
    });
    expect(learnBlankRes.statusCode).toBe(422);
    expect((learnBlankRes.json() as { code: string }).code).toBe(
      "LEARN_MISSING_MATCH_TEXT",
    );

    // 3. Voided transaction cannot be tagged (409 TRANSACTION_VOIDED)
    const voidRes = await apiReq(
      owner,
      "POST",
      `/api/v1/transactions/${txBlank.id}/void`,
      { revision: txBlank.revision },
    );
    expect(voidRes.statusCode).toBe(200);

    const tagVoidedRes = await apiReq(
      owner,
      "PUT",
      `/api/v1/transactions/${txBlank.id}/tags`,
      { tagIds: [] },
    );
    expect(tagVoidedRes.statusCode).toBe(409);
    expect((tagVoidedRes.json() as { code: string }).code).toBe(
      "TRANSACTION_VOIDED",
    );

    // 4. Empty filters {} -> 422 EMPTY_RULE_FILTERS
    const emptyFiltersRes = await apiReq(owner, "POST", "/api/v1/rules", {
      name: "Empty Filters",
      categoryId: catRent.id,
      filters: {},
    });
    expect(emptyFiltersRes.statusCode).toBe(422);
    expect((emptyFiltersRes.json() as { code: string }).code).toBe(
      "EMPTY_RULE_FILTERS",
    );

    // 5. Archiving a category targeted by an existing rule does NOT break future transaction posting
    const archiveRentRes = await apiReq(
      owner,
      "PATCH",
      `/api/v1/categories/${catRent.id}`,
      { revision: catRent.revision, archived: true },
    );
    expect(archiveRentRes.statusCode).toBe(200);

    const postAfterArchiveRes = await apiReq(
      owner,
      "POST",
      "/api/v1/transactions",
      {
        accountId,
        bookedOn: "2025-03-01",
        amountMinor: "-250000",
        payee: "",
        title: "Czynsz mieszkanie luty",
      },
    );
    expect(postAfterArchiveRes.statusCode).toBe(201);
    expect(
      (postAfterArchiveRes.json() as { transaction: { categoryId: string | null } })
        .transaction.categoryId,
    ).toBeNull();
  });

  it("Fix Round 1 regressions: blocks archiving parent with active children, detaches source_fingerprint when editing learned filters, and runs bounded keyset previewLearn accurately with Polish diacritics", async () => {
    const owner = await signUpUser("Owner FixRound1");

    const accRes = await apiReq(owner, "POST", "/api/v1/accounts", {
      name: "Fix1 Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "shared",
      openingBalanceMinor: "0",
      openingBalanceOn: "2025-01-01",
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    // --- Regression 1: Archiving parent category with active subcategories ---
    const parentRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Mieszkanie",
      kind: "expense",
      visibility: "shared",
    });
    expect(parentRes.statusCode).toBe(201);
    const parent = (
      parentRes.json() as { category: { id: string; revision: string } }
    ).category;

    const childRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Prąd",
      kind: "expense",
      visibility: "shared",
      parentCategoryId: parent.id,
    });
    expect(childRes.statusCode).toBe(201);
    const child = (
      childRes.json() as { category: { id: string; revision: string } }
    ).category;

    // Archiving parent while child is active -> 409 CATEGORY_HAS_ACTIVE_CHILDREN
    const archiveParentBlocked = await apiReq(
      owner,
      "PATCH",
      `/api/v1/categories/${parent.id}`,
      { revision: parent.revision, archived: true },
    );
    expect(archiveParentBlocked.statusCode).toBe(409);
    expect((archiveParentBlocked.json() as { code: string }).code).toBe(
      "CATEGORY_HAS_ACTIVE_CHILDREN",
    );

    // Archive child first, then parent archival succeeds (200)
    const archiveChildOk = await apiReq(
      owner,
      "PATCH",
      `/api/v1/categories/${child.id}`,
      { revision: child.revision, archived: true },
    );
    expect(archiveChildOk.statusCode).toBe(200);
    const archivedChild = (
      archiveChildOk.json() as { category: { id: string; revision: string } }
    ).category;

    const archiveParentOk = await apiReq(
      owner,
      "PATCH",
      `/api/v1/categories/${parent.id}`,
      { revision: parent.revision, archived: true },
    );
    expect(archiveParentOk.statusCode).toBe(200);

    // Restoring archived child while parent is still archived -> 422 CATEGORY_ARCHIVED
    const restoreUnderArchived = await apiReq(
      owner,
      "PATCH",
      `/api/v1/categories/${archivedChild.id}`,
      { revision: archivedChild.revision, archived: false },
    );
    expect(restoreUnderArchived.statusCode).toBe(422);
    expect((restoreUnderArchived.json() as { code: string }).code).toBe(
      "CATEGORY_ARCHIVED",
    );

    // Defense-in-depth: if a legacy active child exists under an archived parent, renaming it still succeeds (200)
    await adminPool.query(
      "UPDATE public.categories SET archived_at = NULL WHERE id = $1::uuid",
      [archivedChild.id],
    );
    const renameLegacyActiveChild = await apiReq(
      owner,
      "PATCH",
      `/api/v1/categories/${archivedChild.id}`,
      { revision: archivedChild.revision, name: "Energia elektryczna" },
    );
    expect(renameLegacyActiveChild.statusCode).toBe(200);
    expect(
      (renameLegacyActiveChild.json() as { category: { name: string } }).category
        .name,
    ).toBe("Energia elektryczna");

    // --- Regression 2: Editing learned rule's filters clears source_fingerprint ---
    const foodCatRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Spożywcze",
      kind: "expense",
      visibility: "shared",
    });
    expect(foodCatRes.statusCode).toBe(201);
    const foodCatId = (foodCatRes.json() as { category: { id: string } })
      .category.id;

    const otherCatRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Chemia",
      kind: "expense",
      visibility: "shared",
    });
    expect(otherCatRes.statusCode).toBe(201);
    const otherCatId = (otherCatRes.json() as { category: { id: string } })
      .category.id;

    const txBiedronkaRes = await apiReq(owner, "POST", "/api/v1/transactions", {
      accountId,
      bookedOn: "2025-02-01",
      amountMinor: "-4200",
      payee: "Biedronka",
      title: "Zakupy",
    });
    expect(txBiedronkaRes.statusCode).toBe(201);
    const txBiedronkaId = (
      txBiedronkaRes.json() as { transaction: { id: string } }
    ).transaction.id;

    const learnInitial = await apiReq(owner, "POST", "/api/v1/rules/learn", {
      transactionId: txBiedronkaId,
      categoryId: foodCatId,
    });
    expect(learnInitial.statusCode).toBe(201);
    const learnedRule = (
      learnInitial.json() as {
        rule: {
          id: string;
          revision: string;
          sourceFingerprint: string | null;
        };
      }
    ).rule;
    expect(learnedRule.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);

    // Metadata-only edit (same filters) preserves sourceFingerprint
    const renameLearned = await apiReq(
      owner,
      "PATCH",
      `/api/v1/rules/${learnedRule.id}`,
      {
        revision: learnedRule.revision,
        name: "Moja Biedronka",
        filters: { payee: "Biedronka" },
      },
    );
    expect(renameLearned.statusCode).toBe(200);
    const renamedRule = (
      renameLearned.json() as {
        rule: { id: string; revision: string; sourceFingerprint: string | null };
      }
    ).rule;
    expect(renamedRule.sourceFingerprint).toBe(learnedRule.sourceFingerprint);

    // Repurposing filters clears sourceFingerprint so learn() won't hijack it
    const repurposeRule = await apiReq(
      owner,
      "PATCH",
      `/api/v1/rules/${renamedRule.id}`,
      {
        revision: renamedRule.revision,
        name: "Lidl zakupy",
        filters: { payee: "Lidl" },
      },
    );
    expect(repurposeRule.statusCode).toBe(200);
    const repurposedRule = (
      repurposeRule.json() as {
        rule: {
          id: string;
          categoryId: string;
          sourceFingerprint: string | null;
          filters: { payee?: string };
        };
      }
    ).rule;
    expect(repurposedRule.sourceFingerprint).toBeNull();
    expect(repurposedRule.filters.payee).toBe("Lidl");

    // Subsequent previewLearn & learn on Biedronka must create a fresh rule, NOT hijack Lidl rule
    const previewFresh = await apiReq(
      owner,
      "POST",
      "/api/v1/rules/learn/preview",
      {
        transactionId: txBiedronkaId,
        categoryId: otherCatId,
      },
      { omitIdempotencyKey: true },
    );
    expect(previewFresh.statusCode).toBe(200);
    const previewFreshBody = (
      previewFresh.json() as {
        preview: { action: string; existingRuleId: string | null };
      }
    ).preview;
    expect(previewFreshBody.action).toBe("create");
    expect(previewFreshBody.existingRuleId).toBeNull();

    const learnFresh = await apiReq(owner, "POST", "/api/v1/rules/learn", {
      transactionId: txBiedronkaId,
      categoryId: otherCatId,
    });
    expect(learnFresh.statusCode).toBe(201);
    const freshRule = (
      learnFresh.json() as { rule: { id: string; categoryId: string } }
    ).rule;
    expect(freshRule.id).not.toBe(repurposedRule.id);
    expect(freshRule.categoryId).toBe(otherCatId);
    expect(await countWorkspaceRules(owner.workspaceId)).toBe(2);

    // Verify repurposed Lidl rule kept its original foodCatId & Lidl filter untouched
    const rulesListAfter = await apiReq(owner, "GET", "/api/v1/rules");
    const lidlRuleAfter = (
      rulesListAfter.json() as {
        rules: Array<{
          id: string;
          categoryId: string;
          filters: { payee?: string };
        }>;
      }
    ).rules.find((r) => r.id === repurposedRule.id);
    expect(lidlRuleAfter?.categoryId).toBe(foodCatId);
    expect(lidlRuleAfter?.filters.payee).toBe("Lidl");

    // --- Regression 3: Bounded keyset-paginated previewLearn with Polish diacritics & splits ---
    const postTx = async (
      bookedOn: string,
      payee: string,
      opts: { categoryId?: string | null; splits?: Array<{ categoryId: string; amountMinor: string }> } = {},
    ) => {
      const res = await apiReq(owner, "POST", "/api/v1/transactions", {
        accountId,
        bookedOn,
        amountMinor: "-2000",
        payee,
        title: "Płatność",
        ...opts,
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { transaction: { id: string } }).transaction.id;
    };

    const txZabka1 = await postTx("2025-02-10", "Żabka — Łódź");
    await postTx("2025-02-11", "ZABKA LODZ 123");
    await postTx("2025-02-12", "Żabka Łódź Centrum", { categoryId: foodCatId });
    // Split transaction has category_id = NULL in DB, but splits exist -> NOT uncategorized!
    await postTx("2025-02-13", "ŻABKA ŁÓDŹ SKLEP", {
      splits: [
        { categoryId: foodCatId, amountMinor: "-1000" },
        { categoryId: otherCatId, amountMinor: "-1000" },
      ],
    });
    await postTx("2025-02-14", "Inny Sklep Łódź");

    await withScope(
      { workspace_id: owner.workspaceId, user_id: owner.userId, role: "owner" },
      async (tx) => {
        // Multi-batch keyset scan (batchSize = 2 across 6 posted transactions)
        const multiBatch = await previewLearn(tx, txZabka1, foodCatId, {
          batchSize: 2,
        });
        expect(multiBatch.matchingTransactionCount).toBe(4);
        // txZabka1 + ZABKA LODZ 123 are uncategorized; categorized + split tx are excluded
        expect(multiBatch.uncategorizedMatchingCount).toBe(2);

        // Scan cap strictly bounds inspected rows (most recent 2 rows: 2025-02-14 Inny Sklep, 2025-02-13 split Żabka)
        const capped = await previewLearn(tx, txZabka1, foodCatId, {
          batchSize: 1,
          maxScanRows: 2,
        });
        expect(capped.matchingTransactionCount).toBe(1);
        expect(capped.uncategorizedMatchingCount).toBe(0);
      },
      { pool: appPool },
    );
  });
});
