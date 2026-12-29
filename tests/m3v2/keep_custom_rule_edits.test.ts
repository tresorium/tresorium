import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXPORTABLE_TABLES } from "../../apps/api/src/export.js";
import { RESTORE_SECTIONS } from "../../apps/api/src/restore.js";
import { applyPack } from "../../apps/api/src/rulePacks.js";
import { buildServer } from "../../apps/api/src/server.js";
import { syncDetailed } from "../../apps/api/src/sync.js";
import { createKeyring, seal } from "../../apps/api/src/vault.js";
import {
  CountryPackDetailResponseSchema,
  CountryPacksResponseSchema,
} from "../../packages/contracts/src/http.js";
import type {
  BankRow,
  RulePack,
} from "../../packages/core/src/ports.js";
import {
  createEnableProvider,
  ENABLE_BANKING_PROVIDER_ID,
} from "../../packages/providers/src/enable.js";
import {
  classify,
  classifyWithOrigin,
  type Rule,
} from "../../packages/core/src/rules.js";
import { NotFoundError, type Scope } from "../../packages/core/src/types.js";
import {
  plMerchantsRulePack,
  registerPlCountryPack,
} from "../../packages/country-packs/pl/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { assertM3v2Namespaces } from "../locales.js";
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
    booked: "2026-03-15",
    occurred: "2026-03-15",
    amount: { minor: -4599n, currency: "PLN" },
    payee: "ZAKUP PRZY UŻYCIU KARTY BIEDRONKA 1234",
    title: "Płatność kartą",
    ...overrides,
  };
}

describe("M3v2-04 · Pure classifyWithOrigin precedence (user rules > country pack rules)", () => {
  const accA = "11111111-1111-4111-8111-111111111111";
  const catUser = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const catPack = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const catDetached = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  it("always lets a custom user rule win over a pack rule even when the pack rule has a numerically lower priority", () => {
    const packRule: Rule = {
      id: "00000000-0000-4000-8000-000000000001",
      priority: 10,
      filters: { regex: "\\bbiedronka\\b", regexField: "both" },
      category: catPack,
      origin: "pack",
      pack: {
        packId: "pl-merchants",
        packVersion: "1.0.0",
        ruleKey: "pl-pl-groceries-biedronka",
        categoryKey: "groceries",
        state: "active",
      },
    };
    const userRule: Rule = {
      id: "00000000-0000-4000-8000-000000000099",
      priority: 500,
      filters: { payee: "biedronka" },
      category: catUser,
    };

    const row = makeBankRow();
    const hit = classifyWithOrigin(row, accA, [packRule, userRule]);
    expect(hit).toEqual({
      categoryId: catUser,
      ruleId: userRule.id,
    });
    expect(classify(row, accA, [packRule, userRule])).toBe(catUser);
  });

  it("applies pack normalization and expense-only exclusions strictly to active pack rules without leaking to user rules", () => {
    const packZabka: Rule = {
      id: "00000000-0000-4000-8000-000000000010",
      priority: 150,
      filters: { regex: "\\bzabka\\b", regexField: "both" },
      category: catPack,
      origin: "pack",
      pack: {
        packId: "pl-merchants",
        packVersion: "1.0.0",
        ruleKey: "pl-pl-groceries-zabka",
        categoryKey: "groceries",
        state: "active",
      },
    };

    // Genuine expense with Polish diacritics + bank prefix -> pack rule matches
    const zabkaExpense = makeBankRow({
      payee: "PŁATNOŚĆ KARTĄ ŻABKA — ŁÓDŹ",
      title: "Zakup",
      amount: { minor: -1950n, currency: "PLN" },
    });
    expect(classifyWithOrigin(zabkaExpense, accA, [packZabka])).toEqual({
      categoryId: catPack,
      ruleId: packZabka.id,
    });

    // Refund -> excluded by pack rules
    const zabkaRefund = makeBankRow({
      payee: "ZWROT ŻABKA ŁÓDŹ",
      title: "Zwrot środków",
      amount: { minor: -1950n, currency: "PLN" },
    });
    expect(classifyWithOrigin(zabkaRefund, accA, [packZabka])).toBeNull();

    // Positive inflow -> excluded by pack rules
    const zabkaInflow = makeBankRow({
      payee: "ŻABKA ŁÓDŹ",
      title: "Korekta",
      amount: { minor: 1950n, currency: "PLN" },
    });
    expect(classifyWithOrigin(zabkaInflow, accA, [packZabka])).toBeNull();

    // Detached customized pack rule belongs to user tier (beats active pack rule even at higher priority number)
    const detachedZabka: Rule = {
      id: "00000000-0000-4000-8000-000000000020",
      priority: 900,
      filters: { regex: "\\bzabka\\b", regexField: "both" },
      category: catDetached,
      origin: "user",
      pack: {
        packId: "pl-merchants",
        packVersion: "1.0.0",
        ruleKey: "pl-pl-groceries-zabka",
        categoryKey: "groceries",
        state: "detached",
      },
    };
    expect(
      classifyWithOrigin(zabkaExpense, accA, [packZabka, detachedZabka]),
    ).toEqual({
      categoryId: catDetached,
      ruleId: detachedZabka.id,
    });
  });
});

describe("M3v2-04 · Rule pack install, upgrade, detach, disable, undo, origins & RLS (PG 18.7 + API)", () => {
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
    const email = `rulepack-${crypto.randomBytes(6).toString("hex")}@tresorium.test`;
    const password = `RulePack!-${crypto.randomBytes(8).toString("hex")}`;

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
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [signUpBody.user.id],
    );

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
    } = {},
  ) {
    const headers: Record<string, string> = {
      origin: baseUrl,
      cookie: toCookieHeader(user.jar),
    };
    if (method !== "GET") {
      headers["x-csrf-token"] = user.csrfToken;
      if (!options.omitIdempotencyKey) {
        headers["idempotency-key"] =
          options.idempotencyKey ?? `rp-${crypto.randomUUID()}`;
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

  async function loadScope(
    workspaceId: string,
    visibility: "shared" | "private",
    ownerUserId?: string,
  ): Promise<Scope> {
    const res = ownerUserId
      ? await adminPool.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid AND visibility = $2::text AND owner_user_id = $3::uuid`,
          [workspaceId, visibility, ownerUserId],
        )
      : await adminPool.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid AND visibility = $2::text`,
          [workspaceId, visibility],
        );
    const row = res.rows[0]!;
    return {
      workspace_id: row.workspace_id,
      scope_id: row.id,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
    };
  }

  beforeAll(async () => {
    registerPlCountryPack();
    db = await createTestDatabase();
    const url = await db.createFreshDatabase();
    const { appliedVersions } = await migrate({ connectionString: url });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(30);

    adminPool = db.createPool(url);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"], url);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"], url);
    const bootstrapUrl = await db.createRestrictedLoginUrl(
      ["tresorium_bootstrap"],
      url,
    );
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"], url);

    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: true,
      rateLimit: false,
      keyring,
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
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  });

  it("installs idempotently (second.added === 0), preserves edited/detached rules across reinstall & upgrade, reverts only untouched pack assignments on undo (undo.undone === 1), enforces user-rule precedence, and blocks foreign scopes with 404", async () => {
    const owner = await signUpUser("RulePack Owner");
    const outsider = await signUpUser("RulePack Outsider");

    // Enable country_packs (simple PL preset)
    const prefsRes = await apiReq(owner, "PUT", "/api/v1/preferences", {
      locale: "pl",
      country: "PL",
      timezone: "Europe/Warsaw",
      baseCurrency: "PLN",
      preset: "simple",
      onboardingCompleted: true,
    });
    expect(prefsRes.statusCode).toBe(200);

    const outsiderPrefsRes = await apiReq(outsider, "PUT", "/api/v1/preferences", {
      locale: "pl",
      country: "PL",
      timezone: "Europe/Warsaw",
      baseCurrency: "PLN",
      preset: "simple",
      onboardingCompleted: true,
    });
    expect(outsiderPrefsRes.statusCode).toBe(200);

    // 1. GET /api/v1/packs and /api/v1/packs/pl expose rulePacks counts and list
    const packsRes = await apiReq(owner, "GET", "/api/v1/packs");
    expect(packsRes.statusCode).toBe(200);
    const packsBody = CountryPacksResponseSchema.parse(packsRes.json());
    const plSummary = packsBody.packs.find((p) => p.country === "pl");
    expect(plSummary).toBeDefined();
    expect(plSummary!.counts.rulePacks).toBeGreaterThanOrEqual(1);
    expect(plSummary!.plugins.rulePacks).toContainEqual({
      id: "pl-merchants",
      version: "1.0.0",
    });

    const plDetailRes = await apiReq(owner, "GET", "/api/v1/packs/pl");
    expect(plDetailRes.statusCode).toBe(200);
    const plDetail = CountryPackDetailResponseSchema.parse(plDetailRes.json());
    expect(plDetail.pack.counts.rulePacks).toBeGreaterThanOrEqual(1);
    expect(plDetail.pack.plugins.rulePacks).toContainEqual({
      id: "pl-merchants",
      version: "1.0.0",
    });

    // 2. Domain applyPack: two installs -> second.added === 0
    const ownerSharedScope = await loadScope(owner.workspaceId, "shared");
    const outsiderSharedScope = await loadScope(outsider.workspaceId, "shared");
    const ownerCtx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };

    const firstInstall = await withScope(
      ownerCtx,
      (tx) => applyPack(tx, ownerSharedScope, plMerchantsRulePack, "install"),
      { pool: appPool },
    );
    expect(firstInstall.added).toBe(plMerchantsRulePack.rules.length);
    expect(firstInstall.kept).toBe(0);
    expect(firstInstall.undone).toBe(0);

    const secondInstall = await withScope(
      ownerCtx,
      (tx) => applyPack(tx, ownerSharedScope, plMerchantsRulePack, "install"),
      { pool: appPool },
    );
    expect(secondInstall.added).toBe(0);
    expect(secondInstall.kept).toBe(plMerchantsRulePack.rules.length);
    expect(secondInstall.undone).toBe(0);

    // Foreign scope passed to applyPack -> 404 NotFoundError
    await expect(
      withScope(
        ownerCtx,
        (tx) =>
          applyPack(tx, outsiderSharedScope, plMerchantsRulePack, "install"),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(NotFoundError);

    // 3. Create account + custom category; post two pack-classified transactions, manually fix one -> undo.undone === 1
    const accRes = await apiReq(owner, "POST", "/api/v1/accounts", {
      name: "Konto Główne",
      kind: "checking",
      currency: "PLN",
      openingBalanceOn: "2026-01-01",
      visibility: "shared",
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    const customCatRes = await apiReq(owner, "POST", "/api/v1/categories", {
      name: "Moje Specjalne",
      kind: "expense",
      visibility: "shared",
    });
    expect(customCatRes.statusCode).toBe(201);
    const customCategoryId = (
      customCatRes.json() as { category: { id: string } }
    ).category.id;

    const tx1Res = await apiReq(owner, "POST", "/api/v1/transactions", {
      accountId,
      bookedOn: "2026-03-10",
      amountMinor: "-4599",
      payee: "ZAKUP PRZY UŻYCIU KARTY BIEDRONKA 1234",
      title: "Zakupy spożywcze",
    });
    expect(tx1Res.statusCode).toBe(201);
    const tx1 = (
      tx1Res.json() as {
        transaction: { id: string; categoryId: string | null; revision: string };
      }
    ).transaction;
    expect(tx1.categoryId).not.toBeNull();

    const tx2Res = await apiReq(owner, "POST", "/api/v1/transactions", {
      accountId,
      bookedOn: "2026-03-11",
      amountMinor: "-2999",
      payee: "SPOTIFY AB STOCKHOLM",
      title: "Subskrypcja",
    });
    expect(tx2Res.statusCode).toBe(201);
    const tx2 = (
      tx2Res.json() as {
        transaction: { id: string; categoryId: string | null; revision: string };
      }
    ).transaction;
    expect(tx2.categoryId).not.toBeNull();

    // Manually override tx1 category
    const editTx1Res = await apiReq(owner, "PATCH", `/api/v1/transactions/${tx1.id}`, {
      revision: tx1.revision,
      categoryId: customCategoryId,
    });
    expect(editTx1Res.statusCode).toBe(200);

    // Verify undo over HTTP requires explicit confirmUndo: true
    const undoNoConfirmRes = await apiReq(
      owner,
      "POST",
      "/api/v1/rule-packs/pl-merchants/apply",
      { mode: "undo", visibility: "shared" },
    );
    expect(undoNoConfirmRes.statusCode).toBe(422);

    // Run domain undo -> ONLY untouched tx2 is reverted!
    const undoResult = await withScope(
      ownerCtx,
      (tx) => applyPack(tx, ownerSharedScope, plMerchantsRulePack, "undo"),
      { pool: appPool },
    );
    expect(undoResult.undone).toBe(1);

    // Check DB state: tx1 still has manual category, tx2 reverted to null, rules disabled (not deleted!)
    const txCheck = await adminPool.query<{
      id: string;
      category_id: string | null;
    }>(
      `SELECT id, category_id
       FROM public.transactions
       WHERE id = ANY($1::uuid[])`,
      [[tx1.id, tx2.id]],
    );
    const txCatById = new Map(txCheck.rows.map((r) => [r.id, r.category_id]));
    expect(txCatById.get(tx1.id)).toBe(customCategoryId);
    expect(txCatById.get(tx2.id)).toBeNull();

    const rulesAfterUndo = await adminPool.query<{
      enabled: boolean;
      cnt: string;
    }>(
      `SELECT enabled, COUNT(*)::text AS cnt
       FROM public.rules
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid
       GROUP BY enabled`,
      [ownerSharedScope.workspace_id, ownerSharedScope.scope_id],
    );
    expect(rulesAfterUndo.rows).toEqual([
      { enabled: false, cnt: String(plMerchantsRulePack.rules.length) },
    ]);

    // 4. Re-install re-enables untouched disabled rules with added === 0, then manual edit & explicit detach survive reinstall + upgrade
    const reinstallAfterUndo = await withScope(
      ownerCtx,
      (tx) => applyPack(tx, ownerSharedScope, plMerchantsRulePack, "install"),
      { pool: appPool },
    );
    expect(reinstallAfterUndo.added).toBe(0);

    const rulesListRes = await apiReq(owner, "GET", "/api/v1/rules?view=ours");
    expect(rulesListRes.statusCode).toBe(200);
    const listedRules = (
      rulesListRes.json() as {
        rules: Array<{
          id: string;
          name: string;
          priority: number;
          categoryId: string;
          enabled: boolean;
          revision: string;
          pack: {
            packId: string;
            packVersion: string;
            ruleKey: string;
            categoryKey: string;
            state: "active" | "disabled" | "detached";
          } | null;
        }>;
      }
    ).rules;

    const biedronkaRule = listedRules.find(
      (r) => r.pack?.ruleKey === "pl-pl-groceries-biedronka",
    );
    const spotifyRule = listedRules.find(
      (r) => r.pack?.ruleKey === "pl-pl-subscriptions-spotify",
    );
    expect(biedronkaRule).toBeDefined();
    expect(spotifyRule).toBeDefined();

    // Manually edit Biedronka rule -> detaches from pack while keeping rule_pack_entries row
    const editRuleRes = await apiReq(
      owner,
      "PATCH",
      `/api/v1/rules/${biedronkaRule!.id}`,
      {
        revision: biedronkaRule!.revision,
        categoryId: customCategoryId,
        priority: 500,
      },
    );
    expect(editRuleRes.statusCode).toBe(200);
    const editedBiedronka = (
      editRuleRes.json() as {
        rule: {
          id: string;
          categoryId: string;
          priority: number;
          pack: { state: string; packVersion: string } | null;
        };
      }
    ).rule;
    expect(editedBiedronka.pack?.state).toBe("detached");
    expect(editedBiedronka.pack?.packVersion).toBe("1.0.0");

    // Explicitly detach Spotify rule
    const detachRes = await apiReq(
      owner,
      "PATCH",
      `/api/v1/rules/${spotifyRule!.id}`,
      {
        revision: spotifyRule!.revision,
        detachFromPack: true,
      },
    );
    expect(detachRes.statusCode).toBe(200);
    expect(
      (detachRes.json() as { rule: { pack: { state: string } | null } }).rule
        .pack?.state,
    ).toBe("detached");

    // Re-install and upgrade to v2.0.0 MUST NOT overwrite or duplicate edited/detached rules
    const v2Pack: RulePack = {
      id: "pl-merchants",
      version: "2.0.0",
      rules: [
        ...plMerchantsRulePack.rules.map((r) =>
          r.id === "pl-pl-groceries-lidl"
            ? { ...r, priority: 140, description: "Lidl supermarkets v2" }
            : r,
        ),
        {
          id: "pl-pl-groceries-netto",
          priority: 150,
          categoryKey: "groceries",
          filters: { regex: "\\bnetto\\b", regexField: "both" },
          description: "Netto supermarkets",
          examples: ["NETTO WARSZAWA"],
          reject: ["Wynagrodzenie netto"],
        },
      ],
    };

    const upgradeRes = await withScope(
      ownerCtx,
      (tx) => applyPack(tx, ownerSharedScope, v2Pack, "upgrade"),
      { pool: appPool },
    );
    expect(upgradeRes.added).toBe(1);
    expect(upgradeRes.kept).toBe(plMerchantsRulePack.rules.length);

    // Check edited Biedronka rule kept user's category & priority and wasn't duplicated
    const biedronkaEntries = await adminPool.query<{
      rule_id: string | null;
      state: string;
      pack_version: string;
    }>(
      `SELECT rule_id, state, pack_version
       FROM public.rule_pack_entries
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND pack_id = 'pl-merchants'
         AND rule_key = 'pl-pl-groceries-biedronka'`,
      [ownerSharedScope.workspace_id, ownerSharedScope.scope_id],
    );
    expect(biedronkaEntries.rows).toHaveLength(1);
    expect(biedronkaEntries.rows[0]!.state).toBe("detached");
    expect(biedronkaEntries.rows[0]!.rule_id).toBe(biedronkaRule!.id);

    const biedronkaDbRule = await adminPool.query<{
      category_id: string;
      priority: number;
    }>("SELECT category_id, priority FROM public.rules WHERE id = $1::uuid", [
      biedronkaRule!.id,
    ]);
    expect(biedronkaDbRule.rows[0]).toEqual({
      category_id: customCategoryId,
      priority: 500,
    });

    // 5. User rule with higher priority number (500) beats active pack rule (priority 140 Lidl) live during reconcile/import/tx!
    const customUserLidlRes = await apiReq(owner, "POST", "/api/v1/rules", {
      name: "My Lidl Custom Rule",
      priority: 500,
      filters: { payee: "lidl" },
      categoryId: customCategoryId,
      visibility: "shared",
    });
    expect(customUserLidlRes.statusCode).toBe(201);

    const reconcileRes = await apiReq(owner, "POST", "/api/v1/reconcile", {
      accountId,
      rows: [
        {
          bookedOn: "2026-03-14",
          amountMinor: "-8850",
          currency: "PLN",
          payee: "LIDL SP Z O O WARSZAWA",
          title: "Zakupy",
        },
        {
          bookedOn: "2026-03-14",
          amountMinor: "-2200",
          currency: "PLN",
          payee: "ZAKUP KARTĄ ŻABKA ŁÓDŹ",
          title: "Kawa",
        },
      ],
    });
    expect(reconcileRes.statusCode).toBe(200);
    const postedIds = (reconcileRes.json() as { postedIds: string[] }).postedIds;
    expect(postedIds).toHaveLength(2);

    const recTxCheck = await adminPool.query<{
      id: string;
      payee: string;
      category_id: string | null;
      pack_version: string | null;
    }>(
      `SELECT t.id, t.payee, t.category_id, co.pack_version
       FROM public.transactions t
       LEFT JOIN public.category_origins co
         ON co.workspace_id = t.workspace_id
        AND co.scope_id = t.scope_id
        AND co.transaction_id = t.id
       WHERE t.id = ANY($1::uuid[])`,
      [postedIds],
    );
    const lidlTx = recTxCheck.rows.find((r) => r.payee.includes("LIDL"))!;
    const zabkaTx = recTxCheck.rows.find((r) => r.payee.includes("ŻABKA"))!;
    expect(lidlTx.category_id).toBe(customCategoryId); // User rule (priority 500) beat pack rule (priority 140)!
    expect(lidlTx.pack_version).toBeNull(); // Origin is user rule, not pack
    expect(zabkaTx.category_id).not.toBeNull();
    expect(zabkaTx.pack_version).toBe("2.0.0");

    // 6. Foreign scope / category / rule -> 404 via HTTP
    const outsiderCatRes = await apiReq(outsider, "POST", "/api/v1/categories", {
      name: "Outsider Groceries",
      kind: "expense",
      visibility: "shared",
    });
    expect(outsiderCatRes.statusCode).toBe(201);
    const outsiderCategoryId = (
      outsiderCatRes.json() as { category: { id: string } }
    ).category.id;

    const foreignMapPreviewRes = await apiReq(
      owner,
      "POST",
      "/api/v1/rule-packs/pl-merchants/preview",
      {
        visibility: "shared",
        categoryMap: { groceries: outsiderCategoryId },
      },
    );
    expect(foreignMapPreviewRes.statusCode).toBe(404);

    const foreignMapApplyRes = await apiReq(
      owner,
      "POST",
      "/api/v1/rule-packs/pl-merchants/apply",
      {
        mode: "install",
        visibility: "shared",
        categoryMap: { groceries: outsiderCategoryId },
        createMissingCategories: true,
      },
    );
    expect(foreignMapApplyRes.statusCode).toBe(404);

    const foreignRuleDetachRes = await apiReq(
      outsider,
      "PATCH",
      `/api/v1/rules/${biedronkaRule!.id}`,
      { revision: "1", detachFromPack: true },
    );
    expect(foreignRuleDetachRes.statusCode).toBe(404);

    const unknownPackRes = await apiReq(
      owner,
      "POST",
      "/api/v1/rule-packs/nonexistent-pack/preview",
      {},
    );
    expect(unknownPackRes.statusCode).toBe(404);

    // 7. Explicit categoryMap OR createMissingCategories confirmation on clean private scope
    const unmappedApplyRes = await apiReq(
      owner,
      "POST",
      "/api/v1/rule-packs/pl-merchants/apply",
      {
        mode: "install",
        visibility: "private",
      },
    );
    expect(unmappedApplyRes.statusCode).toBe(422);

    // Preview on private scope returns real trial hits, remaining expenses, version, diff, and missingCategoryKeys
    const privAccRes = await apiReq(owner, "POST", "/api/v1/accounts", {
      name: "Konto Prywatne",
      kind: "checking",
      currency: "PLN",
      openingBalanceOn: "2026-01-01",
      visibility: "private",
    });
    expect(privAccRes.statusCode).toBe(201);
    const privAccId = (privAccRes.json() as { account: { id: string } }).account
      .id;

    // Seed 3 uncategorized expenses in private scope: 2 matched (Biedronka, Spotify) + 1 unmatched (Local Bakery)
    for (const row of [
      { payee: "BIEDRONKA 100", title: "Zakupy", amountMinor: "-5000" },
      { payee: "SPOTIFY AB", title: "Abonament", amountMinor: "-2399" },
      { payee: "PIEKARNIA OSIEK", title: "Chleb", amountMinor: "-1200" },
    ]) {
      const r = await apiReq(owner, "POST", "/api/v1/transactions", {
        accountId: privAccId,
        bookedOn: "2026-03-15",
        amountMinor: row.amountMinor,
        payee: row.payee,
        title: row.title,
      });
      expect(r.statusCode).toBe(201);
    }

    const privPreviewRes = await apiReq(
      owner,
      "POST",
      "/api/v1/rule-packs/pl-merchants/preview",
      {
        visibility: "private",
        mode: "install",
        locale: "pl",
      },
    );
    expect(privPreviewRes.statusCode).toBe(200);
    const privPreview = privPreviewRes.json() as {
      packId: string;
      packVersion: string;
      installedVersion: string | null;
      trial: { eligible: number; matched: number; remaining: number };
      diff: { toAdd: number };
      missingCategoryKeys: string[];
    };
    expect(privPreview.packId).toBe("pl-merchants");
    expect(privPreview.packVersion).toBe("1.0.0");
    expect(privPreview.installedVersion).toBeNull();
    expect(privPreview.trial).toEqual({
      eligible: 3,
      matched: 2,
      remaining: 1,
    });
    expect(privPreview.diff.toAdd).toBe(plMerchantsRulePack.rules.length);
    expect(privPreview.missingCategoryKeys.length).toBeGreaterThan(0);

    // Apply on private scope with confirmed createMissingCategories: true -> succeeds
    const privApplyRes = await apiReq(
      owner,
      "POST",
      "/api/v1/rule-packs/pl-merchants/apply",
      {
        mode: "install",
        visibility: "private",
        expectedVersion: "1.0.0",
        createMissingCategories: true,
        locale: "pl",
      },
    );
    expect(privApplyRes.statusCode).toBe(200);
    const privApply = privApplyRes.json() as {
      added: number;
      kept: number;
      undone: number;
      createdCategories: Array<{ categoryKey: string; categoryId: string }>;
    };
    expect(privApply.added).toBe(plMerchantsRulePack.rules.length);
    expect(privApply.createdCategories.length).toBeGreaterThan(0);

    // 7b. CSV import preview -> rule-pack preview with batchId -> CSV import commit records category_origins
    const csvContent = [
      "Date;Payee;Title;Amount;Currency",
      "2026-03-16;ROSSMANN SDP 421;Kosmetyki;-49,90;PLN",
      "2026-03-16;LOKALNY WARZYWNIAK;Jabłka;-15,00;PLN",
    ].join("\n");
    const importPreviewRes = await apiReq(
      owner,
      "POST",
      "/api/v1/imports/preview",
      {
        accountId: privAccId,
        fileBase64: Buffer.from(csvContent, "utf8").toString("base64"),
        mapping: {
          delimiter: ";",
          headerRowIndex: 0,
          columns: {
            booked: 0,
            payee: 1,
            title: 2,
            amount: 3,
            currency: 4,
          },
          amountMode: "signed",
          decimalSeparator: ",",
          dateFormat: "YYYY-MM-DD",
        },
      },
    );
    expect(importPreviewRes.statusCode).toBe(200);
    const importPreviewBody = importPreviewRes.json() as {
      status: string;
      batch: { id: string; revision: string; inputHash: string };
    };
    expect(importPreviewBody.status).toBe("ready");

    const batchPackPreviewRes = await apiReq(
      owner,
      "POST",
      "/api/v1/rule-packs/pl-merchants/preview",
      {
        visibility: "private",
        batchId: importPreviewBody.batch.id,
      },
    );
    expect(batchPackPreviewRes.statusCode).toBe(200);
    const batchPackPreview = batchPackPreviewRes.json() as {
      trial: { eligible: number; matched: number; remaining: number };
    };
    expect(batchPackPreview.trial).toEqual({
      eligible: 2,
      matched: 1,
      remaining: 1,
    });

    const importCommitRes = await apiReq(
      owner,
      "POST",
      `/api/v1/imports/${importPreviewBody.batch.id}/commit`,
      {
        revision: importPreviewBody.batch.revision,
        inputHash: importPreviewBody.batch.inputHash,
        skipErrors: false,
      },
    );
    expect(importCommitRes.statusCode).toBe(200);
    const importCommitBody = importCommitRes.json() as {
      postedIds: string[];
      postedCount: number;
    };
    expect(importCommitBody.postedCount).toBe(2);

    const importOrigins = await adminPool.query<{
      payee: string;
      pack_id: string | null;
      pack_version: string | null;
    }>(
      `SELECT t.payee, co.pack_id, co.pack_version
       FROM public.transactions t
       LEFT JOIN public.category_origins co
         ON co.workspace_id = t.workspace_id
        AND co.scope_id = t.scope_id
        AND co.transaction_id = t.id
       WHERE t.id = ANY($1::uuid[])`,
      [importCommitBody.postedIds],
    );
    const rossmannRow = importOrigins.rows.find((r) =>
      r.payee.includes("ROSSMANN"),
    );
    const localRow = importOrigins.rows.find((r) =>
      r.payee.includes("WARZYWNIAK"),
    );
    expect(rossmannRow?.pack_id).toBe("pl-merchants");
    expect(rossmannRow?.pack_version).toBe("1.0.0");
    expect(localRow?.pack_id).toBeNull();

    // 7c. mode: 'disable' disables untouched pack rules without deleting and keeps detached rules enabled
    const disableRes = await apiReq(
      owner,
      "POST",
      "/api/v1/rule-packs/pl-merchants/apply",
      {
        mode: "disable",
        visibility: "shared",
      },
    );
    expect(disableRes.statusCode).toBe(200);
    const disableBody = disableRes.json() as { disabled: number; undone: number };
    expect(disableBody.disabled).toBeGreaterThan(0);
    expect(disableBody.undone).toBe(0);

    const detachedStillEnabled = await adminPool.query<{ enabled: boolean }>(
      "SELECT enabled FROM public.rules WHERE id = $1::uuid",
      [biedronkaRule!.id],
    );
    expect(detachedStillEnabled.rows[0]?.enabled).toBe(true);

    // 7d. Deleting a pack rule preserves detached tombstone so reinstall never duplicates/recreates it
    const privRulesRes = await apiReq(owner, "GET", "/api/v1/rules?view=mine");
    expect(privRulesRes.statusCode).toBe(200);
    const privZabkaRule = (
      privRulesRes.json() as {
        rules: Array<{ id: string; pack: { ruleKey: string } | null }>;
      }
    ).rules.find((r) => r.pack?.ruleKey === "pl-pl-groceries-zabka")!;
    expect(privZabkaRule).toBeDefined();

    const delRuleRes = await apiReq(
      owner,
      "DELETE",
      `/api/v1/rules/${privZabkaRule.id}`,
    );
    expect(delRuleRes.statusCode).toBe(204);

    const reinstallPrivRes = await apiReq(
      owner,
      "POST",
      "/api/v1/rule-packs/pl-merchants/apply",
      {
        mode: "install",
        visibility: "private",
        createMissingCategories: true,
      },
    );
    expect(reinstallPrivRes.statusCode).toBe(200);
    expect((reinstallPrivRes.json() as { added: number }).added).toBe(0);

    const tombstoneCheck = await adminPool.query<{
      rule_id: string | null;
      state: string;
    }>(
      `SELECT rule_id, state
       FROM public.rule_pack_entries
       WHERE workspace_id = $1::uuid
         AND visibility = 'private'
         AND pack_id = 'pl-merchants'
         AND rule_key = 'pl-pl-groceries-zabka'`,
      [owner.workspaceId],
    );
    expect(tombstoneCheck.rows).toEqual([{ rule_id: null, state: "detached" }]);

    // 7e. Disabling country_packs blocks /rule-packs/* with 403 MODULE_DISABLED while keeping existing rules intact
    const disableModRes = await apiReq(owner, "PUT", "/api/v1/preferences", {
      preset: "custom",
      enabledModules: ["budgets"],
    });
    expect(disableModRes.statusCode).toBe(200);
    const blockedPreviewRes = await apiReq(
      owner,
      "POST",
      "/api/v1/rule-packs/pl-merchants/preview",
      {},
    );
    expect(blockedPreviewRes.statusCode).toBe(403);
    expect((blockedPreviewRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );
    const rulesAfterModOff = await apiReq(owner, "GET", "/api/v1/rules?view=all");
    expect(rulesAfterModOff.statusCode).toBe(200);
    expect(
      (rulesAfterModOff.json() as { rules: unknown[] }).rules.length,
    ).toBeGreaterThan(0);

    // 8. Export & Restore registries include rule_pack_entries and category_origins
    const exportNames = EXPORTABLE_TABLES.map((t) => t.tableName);
    expect(exportNames).toContain("rule_pack_entries");
    expect(exportNames).toContain("category_origins");

    const restoreNames = RESTORE_SECTIONS.map((s) => s.tableName);
    expect(restoreNames).toContain("rule_pack_entries");
    expect(restoreNames).toContain("category_origins");
    expect(restoreNames.indexOf("rules")).toBeLessThan(
      restoreNames.indexOf("rule_pack_entries"),
    );
    expect(restoreNames.indexOf("transactions")).toBeLessThan(
      restoreNames.indexOf("category_origins"),
    );
    expect(restoreNames.indexOf("rules")).toBeLessThan(
      restoreNames.indexOf("category_origins"),
    );

    // 9. Re-enable country_packs so bank sync path (`syncDetailed`) applies managed pack rules and records category_origins
    const reenableModRes = await apiReq(owner, "PUT", "/api/v1/preferences", {
      preset: "custom",
      enabledModules: ["budgets", "country_packs"],
    });
    expect(reenableModRes.statusCode).toBe(200);

    const ownerPrivScope = await loadScope(
      owner.workspaceId,
      "private",
      owner.userId,
    );
    const connId = crypto.randomUUID();
    const remoteUid = "remote-acc-orlen-1";
    const { privateKey: rsaPrivateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    await withScope(
      ownerCtx,
      async (tx) => {
        const sessionBytes = new Uint8Array(
          Buffer.from(
            JSON.stringify({
              v: 1,
              provider: ENABLE_BANKING_PROVIDER_ID,
              sessionId: "sess-rulepack-1",
              aspspName: "Mock Bank PL",
              aspspCountry: "PL",
              psuType: "personal",
              authorizedAt: "2026-03-01T10:00:00.000Z",
            }),
            "utf8",
          ),
        );
        const env = await seal(tx, ownerPrivScope, connId, sessionBytes, {
          keyring,
        });
        await tx.client.query(
          `INSERT INTO public.bank_connections (
             id, workspace_id, scope_id, owner_user_id, visibility,
             connected_by_user_id, provider, aspsp_name, aspsp_country, psu_type,
             status, valid_until,
             session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             $4::uuid, 'enable_banking', 'Mock Bank PL', 'PL', 'personal',
             'active', now() + interval '60 days',
             $5::uuid, $6::integer, $7::bytea, $8::bytea, $9::bytea
           )`,
          [
            connId,
            ownerPrivScope.workspace_id,
            ownerPrivScope.scope_id,
            ownerPrivScope.owner_user_id,
            env.keyId,
            env.version,
            Buffer.from(env.nonce),
            Buffer.from(env.tag),
            Buffer.from(env.ciphertext),
          ],
        );
        await tx.client.query(
          `INSERT INTO public.bank_account_links (
             workspace_id, scope_id, owner_user_id, visibility,
             bank_connection_id, remote_account_uid, account_id,
             account_name, currency, active
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, $5::text, $6::uuid,
             'Konto Prywatne', 'PLN', true
           )`,
          [
            ownerPrivScope.workspace_id,
            ownerPrivScope.scope_id,
            ownerPrivScope.owner_user_id,
            connId,
            remoteUid,
            privAccId,
          ],
        );
      },
      { pool: appPool },
    );

    const mockEnableProvider = createEnableProvider({
      appId: crypto.randomUUID(),
      privateKeyPem: rsaPrivateKey,
      redirectUrl: `${baseUrl}/api/v1/banks/callback`,
      fetchImpl: async (input) => {
        const urlStr = typeof input === "string" ? input : String(input);
        const makeResp = (body: unknown) => ({
          status: 200,
          ok: true,
          headers: {
            get: (k: string) =>
              k.toLowerCase() === "content-type" ? "application/json" : null,
          },
          text: async () => JSON.stringify(body),
        });
        if (urlStr.includes("/balances")) {
          return makeResp({
            balances: [
              {
                balance_amount: { amount: "1200.00", currency: "PLN" },
                balance_type: "CLBD",
                reference_date: "2026-03-17",
              },
            ],
          });
        }
        return makeResp({
          transactions: [
            {
              entry_reference: "bank-sync-orlen-001",
              booking_date: "2026-03-17",
              value_date: "2026-03-17",
              status: "BOOK",
              credit_debit_indicator: "DBIT",
              transaction_amount: { amount: "245.50", currency: "PLN" },
              creditor: { name: "PKN ORLEN STACJA 442" },
              remittance_information: ["Paliwo ON"],
            },
          ],
          continuation_key: null,
        });
      },
    });

    const syncResult = await syncDetailed(
      ownerCtx,
      { id: connId, provider: ENABLE_BANKING_PROVIDER_ID },
      {
        pool: appPool,
        keyring,
        bankSyncProvider: mockEnableProvider,
        now: () => new Date("2026-03-17T12:00:00.000Z"),
      },
    );
    expect(syncResult.bookedCount).toBe(1);

    const syncedOriginCheck = await adminPool.query<{
      payee: string;
      category_id: string | null;
      pack_id: string | null;
      pack_version: string | null;
    }>(
      `SELECT t.payee, t.category_id, co.pack_id, co.pack_version
       FROM public.transactions t
       LEFT JOIN public.category_origins co
         ON co.workspace_id = t.workspace_id
        AND co.scope_id = t.scope_id
        AND co.transaction_id = t.id
       WHERE t.workspace_id = $1::uuid
         AND t.scope_id = $2::uuid
         AND t.source_id = 'bank-sync-orlen-001'`,
      [ownerPrivScope.workspace_id, ownerPrivScope.scope_id],
    );
    expect(syncedOriginCheck.rows).toHaveLength(1);
    expect(syncedOriginCheck.rows[0]!.category_id).not.toBeNull();
    expect(syncedOriginCheck.rows[0]!.pack_id).toBe("pl-merchants");
    expect(syncedOriginCheck.rows[0]!.pack_version).toBe("1.0.0");
  }, 60_000);

  it("preserves prior pack_version when mode:'install' re-enables disabled rules and keeps computePackDiff aligned with applyPack for custom category mappings on upgrade", async () => {
    const user = await signUpUser("RulePack Fix Regressions");
    const prefsRes = await apiReq(user, "PUT", "/api/v1/preferences", {
      locale: "pl",
      country: "PL",
      timezone: "Europe/Warsaw",
      baseCurrency: "PLN",
      preset: "simple",
      onboardingCompleted: true,
    });
    expect(prefsRes.statusCode).toBe(200);

    const userSharedScope = await loadScope(user.workspaceId, "shared");
    const userCtx = {
      workspace_id: user.workspaceId,
      user_id: user.userId,
      role: "owner" as const,
    };

    // Seed BOTH a default-named category ("Zakupy spożywcze") and a custom category ("Moje Zakupy")
    const defaultGroceriesRes = await apiReq(user, "POST", "/api/v1/categories", {
      name: "Zakupy spożywcze",
      kind: "expense",
      visibility: "shared",
    });
    expect(defaultGroceriesRes.statusCode).toBe(201);
    const defaultGroceriesId = (
      defaultGroceriesRes.json() as { category: { id: string } }
    ).category.id;

    const customGroceriesRes = await apiReq(user, "POST", "/api/v1/categories", {
      name: "Moje Zakupy",
      kind: "expense",
      visibility: "shared",
    });
    expect(customGroceriesRes.statusCode).toBe(201);
    const customGroceriesId = (
      customGroceriesRes.json() as { category: { id: string } }
    ).category.id;

    // 1. Install v1.0.0 with explicit custom categoryMap for groceries
    const installRes = await withScope(
      userCtx,
      (tx) =>
        applyPack(tx, userSharedScope, plMerchantsRulePack, "install", {
          categoryMap: { groceries: customGroceriesId },
          createMissingCategories: true,
        }),
      { pool: appPool },
    );
    expect(installRes.added).toBe(plMerchantsRulePack.rules.length);

    // 2. Preview & apply upgrade WITHOUT explicit categoryMap:
    //    computePackDiff MUST agree with applyPack (toUpdate === 0, updated === 0) and preserve customGroceriesId
    const previewNoMapRes = await apiReq(
      user,
      "POST",
      "/api/v1/rule-packs/pl-merchants/preview",
      { visibility: "shared", mode: "upgrade" },
    );
    expect(previewNoMapRes.statusCode).toBe(200);
    const previewNoMap = previewNoMapRes.json() as {
      diff: { toUpdate: number; toKeep: number };
    };
    expect(previewNoMap.diff.toUpdate).toBe(0);
    expect(previewNoMap.diff.toKeep).toBe(plMerchantsRulePack.rules.length);

    const applyNoMapRes = await withScope(
      userCtx,
      (tx) => applyPack(tx, userSharedScope, plMerchantsRulePack, "upgrade"),
      { pool: appPool },
    );
    expect(applyNoMapRes.diff.toUpdate).toBe(0);
    expect(applyNoMapRes.updated).toBe(0);

    const groceriesCount = plMerchantsRulePack.rules.filter(
      (r) => r.categoryKey === "groceries",
    ).length;
    const groceriesCatsAfterNoMap = await adminPool.query<{
      category_id: string;
    }>(
      `SELECT r.category_id
       FROM public.rule_pack_entries rpe
       JOIN public.rules r
         ON r.workspace_id = rpe.workspace_id
        AND r.scope_id = rpe.scope_id
        AND r.id = rpe.rule_id
       WHERE rpe.workspace_id = $1::uuid
         AND rpe.scope_id = $2::uuid
         AND rpe.pack_id = 'pl-merchants'
         AND rpe.category_key = 'groceries'`,
      [userSharedScope.workspace_id, userSharedScope.scope_id],
    );
    expect(groceriesCatsAfterNoMap.rows).toHaveLength(groceriesCount);
    expect(
      groceriesCatsAfterNoMap.rows.every(
        (r) => r.category_id === customGroceriesId,
      ),
    ).toBe(true);

    // 3. Preview & apply upgrade WITH explicit categoryMap: both report groceriesCount updates
    const previewExplicitMapRes = await apiReq(
      user,
      "POST",
      "/api/v1/rule-packs/pl-merchants/preview",
      {
        visibility: "shared",
        mode: "upgrade",
        categoryMap: { groceries: defaultGroceriesId },
      },
    );
    expect(previewExplicitMapRes.statusCode).toBe(200);
    const previewExplicitMap = previewExplicitMapRes.json() as {
      diff: { toUpdate: number };
    };
    expect(previewExplicitMap.diff.toUpdate).toBe(groceriesCount);

    const applyExplicitMapRes = await withScope(
      userCtx,
      (tx) =>
        applyPack(tx, userSharedScope, plMerchantsRulePack, "upgrade", {
          categoryMap: { groceries: defaultGroceriesId },
        }),
      { pool: appPool },
    );
    expect(applyExplicitMapRes.diff.toUpdate).toBe(groceriesCount);
    expect(applyExplicitMapRes.updated).toBe(groceriesCount);

    // 4. Disable v1.0.0 rules, then run mode:'install' with v2.0.0:
    //    Re-enabled untouched v1.0.0 rules MUST keep pack_version = '1.0.0' until an explicit upgrade!
    const disableRes = await withScope(
      userCtx,
      (tx) => applyPack(tx, userSharedScope, plMerchantsRulePack, "disable"),
      { pool: appPool },
    );
    expect(disableRes.disabled).toBe(plMerchantsRulePack.rules.length);

    const lidlV1 = plMerchantsRulePack.rules.find(
      (r) => r.id === "pl-pl-groceries-lidl",
    )!;
    const v2Pack: RulePack = {
      id: "pl-merchants",
      version: "2.0.0",
      rules: [
        ...plMerchantsRulePack.rules.map((r) =>
          r.id === "pl-pl-groceries-lidl"
            ? { ...r, priority: 140, description: "Lidl supermarkets v2" }
            : r,
        ),
        {
          id: "pl-pl-groceries-stokrotka-v2",
          priority: 155,
          categoryKey: "groceries",
          filters: { regex: "\\bstokrotka\\b", regexField: "both" },
          description: "Stokrotka supermarkets",
          examples: ["STOKROTKA LUBLIN"],
          reject: ["Kwiat stokrotka"],
        },
      ],
    };

    const reEnableWithV2Install = await withScope(
      userCtx,
      (tx) => applyPack(tx, userSharedScope, v2Pack, "install"),
      { pool: appPool },
    );
    expect(reEnableWithV2Install.added).toBe(1);

    const lidlAfterInstall = await adminPool.query<{
      pack_version: string;
      state: string;
      enabled: boolean;
      priority: number;
    }>(
      `SELECT rpe.pack_version, rpe.state, r.enabled, r.priority
       FROM public.rule_pack_entries rpe
       JOIN public.rules r
         ON r.workspace_id = rpe.workspace_id
        AND r.scope_id = rpe.scope_id
        AND r.id = rpe.rule_id
       WHERE rpe.workspace_id = $1::uuid
         AND rpe.scope_id = $2::uuid
         AND rpe.pack_id = 'pl-merchants'
         AND rpe.rule_key = 'pl-pl-groceries-lidl'`,
      [userSharedScope.workspace_id, userSharedScope.scope_id],
    );
    expect(lidlAfterInstall.rows[0]).toEqual({
      pack_version: "1.0.0",
      state: "active",
      enabled: true,
      priority: lidlV1.priority,
    });

    const stokrotkaAfterInstall = await adminPool.query<{
      pack_version: string;
      state: string;
    }>(
      `SELECT pack_version, state
       FROM public.rule_pack_entries
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND pack_id = 'pl-merchants'
         AND rule_key = 'pl-pl-groceries-stokrotka-v2'`,
      [userSharedScope.workspace_id, userSharedScope.scope_id],
    );
    expect(stokrotkaAfterInstall.rows[0]).toEqual({
      pack_version: "2.0.0",
      state: "active",
    });

    // Explicit upgrade afterwards updates the v1.0.0 entries to 2.0.0 and applies Lidl's v2 priority
    const explicitUpgradeRes = await withScope(
      userCtx,
      (tx) => applyPack(tx, userSharedScope, v2Pack, "upgrade"),
      { pool: appPool },
    );
    expect(explicitUpgradeRes.added).toBe(0);
    expect(explicitUpgradeRes.updated).toBe(plMerchantsRulePack.rules.length);

    const lidlAfterUpgrade = await adminPool.query<{
      pack_version: string;
      priority: number;
    }>(
      `SELECT rpe.pack_version, r.priority
       FROM public.rule_pack_entries rpe
       JOIN public.rules r
         ON r.workspace_id = rpe.workspace_id
        AND r.scope_id = rpe.scope_id
        AND r.id = rpe.rule_id
       WHERE rpe.workspace_id = $1::uuid
         AND rpe.scope_id = $2::uuid
         AND rpe.pack_id = 'pl-merchants'
         AND rpe.rule_key = 'pl-pl-groceries-lidl'`,
      [userSharedScope.workspace_id, userSharedScope.scope_id],
    );
    expect(lidlAfterUpgrade.rows[0]).toEqual({
      pack_version: "2.0.0",
      priority: 140,
    });

    // 5. Preferences gating: availableRulePacks hides RulePack UI when country_packs disabled or country has no pack
    const plPrefsEnabledRes = await apiReq(user, "GET", "/api/v1/preferences");
    expect(plPrefsEnabledRes.statusCode).toBe(200);
    const plPrefsEnabled = plPrefsEnabledRes.json() as {
      enabledModules: string[];
      availableRulePacks: Array<{ id: string; version: string }>;
    };
    expect(plPrefsEnabled.enabledModules).toContain("country_packs");
    expect(plPrefsEnabled.availableRulePacks).toContainEqual({
      id: "pl-merchants",
      version: "1.0.0",
    });

    // Disable country_packs -> availableRulePacks becomes empty
    const disablePackModRes = await apiReq(user, "PUT", "/api/v1/preferences", {
      preset: "custom",
      enabledModules: ["budgets"],
    });
    expect(disablePackModRes.statusCode).toBe(200);
    const disabledPrefs = disablePackModRes.json() as {
      enabledModules: string[];
      availableRulePacks: Array<{ id: string; version: string }>;
    };
    expect(disabledPrefs.enabledModules).not.toContain("country_packs");
    expect(disabledPrefs.availableRulePacks).toEqual([]);

    // Re-enable country_packs but switch country to DE (no rule pack) -> availableRulePacks empty
    const dePrefsRes = await apiReq(user, "PUT", "/api/v1/preferences", {
      country: "DE",
      timezone: "Europe/Berlin",
      baseCurrency: "EUR",
      preset: "custom",
      enabledModules: ["budgets", "country_packs"],
    });
    expect(dePrefsRes.statusCode).toBe(200);
    const dePrefs = dePrefsRes.json() as {
      enabledModules: string[];
      availableRulePacks: Array<{ id: string; version: string }>;
    };
    expect(dePrefs.enabledModules).toContain("country_packs");
    expect(dePrefs.availableRulePacks).toEqual([]);

    // Verify real RulePack availability gate helper matches every preference state
    const rulePackModulePath = path.resolve(
      import.meta.dirname,
      "../../apps/web/src/features/RulePack.tsx",
    );
    const rulePackMod = (await import(rulePackModulePath)) as {
      isRulePackAvailableInPreferences: (
        prefs: {
          enabledModules?: readonly string[];
          availableRulePacks?: readonly { id: string; version: string }[];
        } | null,
        packId?: string,
      ) => boolean;
    };
    expect(
      rulePackMod.isRulePackAvailableInPreferences(
        plPrefsEnabled,
        "pl-merchants",
      ),
    ).toBe(true);
    expect(
      rulePackMod.isRulePackAvailableInPreferences(
        plPrefsEnabled,
        "nonexistent-pack",
      ),
    ).toBe(false);
    expect(
      rulePackMod.isRulePackAvailableInPreferences(
        disabledPrefs,
        "pl-merchants",
      ),
    ).toBe(false);
    expect(
      rulePackMod.isRulePackAvailableInPreferences(dePrefs, "pl-merchants"),
    ).toBe(false);
    expect(
      rulePackMod.isRulePackAvailableInPreferences(null, "pl-merchants"),
    ).toBe(false);
  }, 60_000);

  it("gates active managed rule-pack rules across manual tx, imports, reconcile, and sync when country_packs is disabled while preserving detached/custom rules & category_origins (C3), and enforces receipt preview parity & partial receipt precedence (Minor 11)", async () => {
    const user = await signUpUser("C3ModuleGateUser");
    const userCtx = {
      workspace_id: user.workspaceId,
      user_id: user.userId,
      role: "owner" as const,
    };
    const privScope = await loadScope(user.workspaceId, "private", user.userId);

    // Enable country_packs + receipts_invoices + budgets
    const enableRes = await apiReq(user, "PUT", "/api/v1/preferences", {
      locale: "pl",
      country: "PL",
      timezone: "Europe/Warsaw",
      baseCurrency: "PLN",
      preset: "custom",
      enabledModules: ["budgets", "country_packs", "receipts_invoices"],
      onboardingCompleted: true,
    });
    expect(enableRes.statusCode).toBe(200);

    // Create private checking account & custom categories
    const accRes = await apiReq(user, "POST", "/api/v1/accounts", {
      name: "C3 Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "private",
      openingBalanceMinor: "500000",
      openingBalanceOn: "2026-03-01",
    });
    expect(accRes.statusCode).toBe(201);
    const accId = (accRes.json() as { account: { id: string } }).account.id;

    const customCatRes = await apiReq(user, "POST", "/api/v1/categories", {
      name: "Custom Bakery",
      kind: "expense",
      visibility: "private",
    });
    expect(customCatRes.statusCode).toBe(201);
    const customCatId = (customCatRes.json() as { category: { id: string } })
      .category.id;

    const detachedCatRes = await apiReq(user, "POST", "/api/v1/categories", {
      name: "My Detached Lidl",
      kind: "expense",
      visibility: "private",
    });
    expect(detachedCatRes.statusCode).toBe(201);
    const detachedCatId = (detachedCatRes.json() as { category: { id: string } })
      .category.id;

    // Install pl-merchants into private scope
    const installRes = await withScope(
      userCtx,
      (tx) => applyPack(tx, privScope, plMerchantsRulePack, "install"),
      { pool: appPool },
    );
    expect(installRes.added).toBe(plMerchantsRulePack.rules.length);

    // Create 1 custom user rule ("lokalna piekarnia") and detach 1 pack rule ("lidl")
    const customRuleRes = await apiReq(user, "POST", "/api/v1/rules", {
      name: "Custom Bakery Rule",
      visibility: "private",
      priority: 50,
      filters: { payee: "lokalna piekarnia" },
      categoryId: customCatId,
      enabled: true,
    });
    expect(customRuleRes.statusCode).toBe(201);

    const lidlEntry = await adminPool.query<{
      rule_id: string;
      revision: string;
    }>(
      `SELECT rpe.rule_id, r.revision::text AS revision
       FROM public.rule_pack_entries rpe
       JOIN public.rules r ON r.id = rpe.rule_id
       WHERE rpe.workspace_id = $1::uuid
         AND rpe.scope_id = $2::uuid
         AND rpe.rule_key = 'pl-pl-groceries-lidl'
       LIMIT 1`,
      [user.workspaceId, privScope.scope_id],
    );
    const lidlRuleId = lidlEntry.rows[0]!.rule_id;
    const detachLidlRes = await apiReq(user, "PATCH", `/api/v1/rules/${lidlRuleId}`, {
      revision: lidlEntry.rows[0]!.revision,
      categoryId: detachedCatId,
    });
    expect(detachLidlRes.statusCode).toBe(200);

    // Baseline while country_packs is ENABLED: BIEDRONKA matches managed pack rule and writes category_origins
    const preDisableTxRes = await apiReq(user, "POST", "/api/v1/transactions", {
      accountId: accId,
      bookedOn: "2026-03-02",
      amountMinor: "-4500",
      payee: "BIEDRONKA 101",
      title: "Zakupy baseline",
    });
    expect(preDisableTxRes.statusCode).toBe(201);
    const preDisableTx = (
      preDisableTxRes.json() as {
        transaction: { id: string; categoryId: string | null };
      }
    ).transaction;
    expect(preDisableTx.categoryId).not.toBeNull();
    const managedGroceriesCatId = preDisableTx.categoryId!;

    const originBeforeDisable = await adminPool.query<{
      pack_id: string | null;
      category_id: string;
    }>(
      `SELECT pack_id, category_id
       FROM public.category_origins
       WHERE workspace_id = $1::uuid AND transaction_id = $2::uuid`,
      [user.workspaceId, preDisableTx.id],
    );
    expect(originBeforeDisable.rows).toEqual([
      { pack_id: "pl-merchants", category_id: managedGroceriesCatId },
    ]);

    // -----------------------------------------------------------------------
    // Minor 11a: Preview parity excludes transactions linked to categorized receipt_items
    // Minor 11b: Partially categorized receipt must NOT be overwritten by auto-rules
    // -----------------------------------------------------------------------
    // Create an uncategorized transaction whose payee matches BIEDRONKA and link a categorized receipt_item to it
    const receiptLinkedTxRes = await apiReq(
      user,
      "POST",
      "/api/v1/transactions",
      {
        accountId: accId,
        bookedOn: "2026-03-03",
        amountMinor: "-3000",
        payee: "BIEDRONKA PARAGON",
        title: "Receipt covered",
        categoryId: null,
      },
    );
    expect(receiptLinkedTxRes.statusCode).toBe(201);
    const receiptLinkedTxId = (
      receiptLinkedTxRes.json() as { transaction: { id: string } }
    ).transaction.id;

    // Seed two ready documents: docCovered (linked to receiptLinkedTxId with 1 categorized item)
    // and docPartial (2 items: 1 categorized, 1 uncategorized, vendor BIEDRONKA)
    const { docPartialId } = await withScope(
      userCtx,
      async (tx) => {
        const docCovered = await tx.client.query<{ id: string }>(
          `INSERT INTO public.documents (
             workspace_id, scope_id, owner_user_id, visibility,
             doc_type, original_filename, mime_type, plain_size_bytes,
             captured_on, currency, total_minor, vendor_name, uploaded_by_user_id,
             status, storage_backend, storage_key,
             cipher_size_bytes, plain_sha256, wrapped_file_key,
             wrap_nonce, wrap_tag, content_nonce, content_tag
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'receipt', 'covered.pdf', 'application/pdf', 1024,
             '2026-03-03', 'PLN', 3000, 'BIEDRONKA PARAGON', $3::uuid,
             'ready', 'disk', $4::text,
             1040, $5::bytea, $6::bytea,
             $7::bytea, $8::bytea, $9::bytea, $10::bytea
           )
           RETURNING id`,
          [
            privScope.workspace_id,
            privScope.scope_id,
            privScope.owner_user_id,
            `test/m11/${crypto.randomUUID()}.enc`,
            crypto.randomBytes(32),
            crypto.randomBytes(32),
            crypto.randomBytes(12),
            crypto.randomBytes(16),
            crypto.randomBytes(12),
            crypto.randomBytes(16),
          ],
        );
        await tx.client.query(
          `INSERT INTO public.receipt_items (
             workspace_id, scope_id, owner_user_id, visibility,
             document_id, line_no, label, gross_minor, discount_minor, amount_minor, category_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 1, 'Milk', 3000, 0, 3000, $5::uuid)`,
          [
            privScope.workspace_id,
            privScope.scope_id,
            privScope.owner_user_id,
            docCovered.rows[0]!.id,
            customCatId,
          ],
        );
        await tx.client.query(
          `INSERT INTO public.document_transaction_links (
             workspace_id, scope_id, owner_user_id, visibility,
             document_id, transaction_id, allocated_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 3000)`,
          [
            privScope.workspace_id,
            privScope.scope_id,
            privScope.owner_user_id,
            docCovered.rows[0]!.id,
            receiptLinkedTxId,
          ],
        );

        const docPartial = await tx.client.query<{ id: string }>(
          `INSERT INTO public.documents (
             workspace_id, scope_id, owner_user_id, visibility,
             doc_type, original_filename, mime_type, plain_size_bytes,
             captured_on, currency, total_minor, vendor_name, uploaded_by_user_id,
             status, storage_backend, storage_key,
             cipher_size_bytes, plain_sha256, wrapped_file_key,
             wrap_nonce, wrap_tag, content_nonce, content_tag
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'receipt', 'partial.pdf', 'application/pdf', 1024,
             '2026-03-04', 'PLN', 5000, 'BIEDRONKA 555', $3::uuid,
             'ready', 'disk', $4::text,
             1040, $5::bytea, $6::bytea,
             $7::bytea, $8::bytea, $9::bytea, $10::bytea
           )
           RETURNING id`,
          [
            privScope.workspace_id,
            privScope.scope_id,
            privScope.owner_user_id,
            `test/m11/${crypto.randomUUID()}.enc`,
            crypto.randomBytes(32),
            crypto.randomBytes(32),
            crypto.randomBytes(12),
            crypto.randomBytes(16),
            crypto.randomBytes(12),
            crypto.randomBytes(16),
          ],
        );
        await tx.client.query(
          `INSERT INTO public.receipt_items (
             workspace_id, scope_id, owner_user_id, visibility,
             document_id, line_no, label, gross_minor, discount_minor, amount_minor, category_id
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 1, 'Bread', 2000, 0, 2000, $5::uuid),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 2, 'Mystery Item', 3000, 0, 3000, NULL)`,
          [
            privScope.workspace_id,
            privScope.scope_id,
            privScope.owner_user_id,
            docPartial.rows[0]!.id,
            customCatId,
          ],
        );
        return { docPartialId: docPartial.rows[0]!.id };
      },
      { pool: appPool },
    );

    // Preview on existing uncategorized transactions MUST skip receiptLinkedTxId (has categorized receipt_items) -> 0 eligible/matched!
    const receiptParityPreview = await apiReq(
      user,
      "POST",
      "/api/v1/rule-packs/pl-merchants/preview",
      {
        visibility: "private",
        mode: "install",
      },
    );
    expect(receiptParityPreview.statusCode).toBe(200);
    const previewBody = receiptParityPreview.json() as {
      trial: { eligible: number; matched: number; remaining: number };
    };
    expect(previewBody.trial.eligible).toBe(0);
    expect(previewBody.trial.matched).toBe(0);

    // Creating a transaction from partially categorized receipt MUST NOT let BIEDRONKA auto-rule overwrite it!
    const partialDocTxRes = await apiReq(
      user,
      "POST",
      `/api/v1/documents/${docPartialId}/create-transaction`,
      {
        accountId: accId,
        bookedOn: "2026-03-04",
        amountMinor: "-5000",
        payee: "BIEDRONKA 555",
        title: "Partial receipt purchase",
      },
    );
    expect(partialDocTxRes.statusCode).toBe(201);
    expect(
      (partialDocTxRes.json() as { transaction: { categoryId: string | null } })
        .transaction.categoryId,
    ).toBeNull();

    // -----------------------------------------------------------------------
    // C3: Disable country_packs -> active managed pack rules STOP matching across ALL 4 paths!
    // -----------------------------------------------------------------------
    const disableRes = await apiReq(user, "PUT", "/api/v1/preferences", {
      preset: "custom",
      enabledModules: ["budgets", "receipts_invoices"],
    });
    expect(disableRes.statusCode).toBe(200);

    // Historical category_origins remain completely intact!
    const originAfterDisable = await adminPool.query<{
      pack_id: string | null;
      category_id: string;
    }>(
      `SELECT pack_id, category_id
       FROM public.category_origins
       WHERE workspace_id = $1::uuid AND transaction_id = $2::uuid`,
      [user.workspaceId, preDisableTx.id],
    );
    expect(originAfterDisable.rows).toEqual(originBeforeDisable.rows);

    // Path 1: Manual transactions
    const manualManagedRes = await apiReq(user, "POST", "/api/v1/transactions", {
      accountId: accId,
      bookedOn: "2026-03-05",
      amountMinor: "-4200",
      payee: "BIEDRONKA 202",
      title: "Managed blocked",
    });
    expect(manualManagedRes.statusCode).toBe(201);
    expect(
      (manualManagedRes.json() as { transaction: { categoryId: string | null } })
        .transaction.categoryId,
    ).toBeNull();

    const manualDetachedRes = await apiReq(user, "POST", "/api/v1/transactions", {
      accountId: accId,
      bookedOn: "2026-03-05",
      amountMinor: "-3100",
      payee: "LIDL SKLEP 12",
      title: "Detached still works",
    });
    expect(manualDetachedRes.statusCode).toBe(201);
    expect(
      (manualDetachedRes.json() as { transaction: { categoryId: string | null } })
        .transaction.categoryId,
    ).toBe(detachedCatId);

    const manualCustomRes = await apiReq(user, "POST", "/api/v1/transactions", {
      accountId: accId,
      bookedOn: "2026-03-05",
      amountMinor: "-1200",
      payee: "LOKALNA PIEKARNIA",
      title: "Custom still works",
    });
    expect(manualCustomRes.statusCode).toBe(201);
    expect(
      (manualCustomRes.json() as { transaction: { categoryId: string | null } })
        .transaction.categoryId,
    ).toBe(customCatId);

    // Path 2: CSV Import (commitImportApi)
    const mbankCsv = [
      "mBank S.A. Bankowość Detaliczna;",
      "#Klient;JAN KOWALSKI;",
      "#Za okres;2026-03-01;2026-03-31;",
      "#Waluta;PLN;",
      "",
      "#Data operacji;#Opis operacji;#Rachunek;#Kategoria;#Kwota;",
      "2026-03-06;ZAKUP KARTA BIEDRONKA 303;eKonto;Inne;-22,50 PLN;",
      "2026-03-06;ZAKUP KARTA LIDL 304;eKonto;Inne;-33,50 PLN;",
    ].join("\n");
    const impPrevRes = await apiReq(user, "POST", "/api/v1/imports/preview", {
      accountId: accId,
      fileBase64: Buffer.from(mbankCsv, "utf8").toString("base64"),
    });
    expect(impPrevRes.statusCode).toBe(200);
    const impPrev = impPrevRes.json() as {
      batch: { id: string; revision: string; inputHash: string };
      opening: { accountRevision: string };
    };
    const impCommitRes = await apiReq(
      user,
      "POST",
      `/api/v1/imports/${impPrev.batch.id}/commit`,
      {
        revision: impPrev.batch.revision,
        inputHash: impPrev.batch.inputHash,
        expectedAccountRevision: impPrev.opening.accountRevision,
      },
    );
    expect(impCommitRes.statusCode).toBe(200);
    const impCommitted = impCommitRes.json() as { postedIds: string[] };
    expect(impCommitted.postedIds).toHaveLength(2);
    const impTxRows = await adminPool.query<{
      payee: string;
      title: string;
      category_id: string | null;
    }>(
      `SELECT payee, title, category_id
       FROM public.transactions
       WHERE id = ANY($1::uuid[])
       ORDER BY amount_minor DESC`,
      [impCommitted.postedIds],
    );
    const impBiedronka = impTxRows.rows.find((r) =>
      `${r.payee} ${r.title}`.toUpperCase().includes("BIEDRONKA"),
    )!;
    const impLidl = impTxRows.rows.find((r) =>
      `${r.payee} ${r.title}`.toUpperCase().includes("LIDL"),
    )!;
    expect(impBiedronka.category_id).toBeNull();
    expect(impLidl.category_id).toBe(detachedCatId);

    // Path 3: Reconcile (`POST /api/v1/reconcile`)
    const reconcileRes = await apiReq(user, "POST", "/api/v1/reconcile", {
      accountId: accId,
      rows: [
        {
          sourceId: "rec-biedronka-01",
          bookedOn: "2026-03-07",
          amountMinor: "-1850",
          currency: "PLN",
          payee: "BIEDRONKA 404",
          title: "Reconcile managed blocked",
        },
        {
          sourceId: "rec-bakery-01",
          bookedOn: "2026-03-07",
          amountMinor: "-950",
          currency: "PLN",
          payee: "LOKALNA PIEKARNIA",
          title: "Reconcile custom works",
        },
      ],
    });
    expect(reconcileRes.statusCode).toBe(200);
    const recRows = await adminPool.query<{
      source_id: string;
      category_id: string | null;
    }>(
      `SELECT source_id, category_id
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND source_id IN ('rec-biedronka-01', 'rec-bakery-01')
       ORDER BY source_id ASC`,
      [user.workspaceId],
    );
    expect(recRows.rows).toEqual([
      { source_id: "rec-bakery-01", category_id: customCatId },
      { source_id: "rec-biedronka-01", category_id: null },
    ]);

    // Path 4: Bank sync (`syncDetailed`)
    const connId = crypto.randomUUID();
    const { privateKey: c3RsaKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    await withScope(
      userCtx,
      async (tx) => {
        const sessionBytes = new Uint8Array(
          Buffer.from(
            JSON.stringify({
              v: 1,
              provider: ENABLE_BANKING_PROVIDER_ID,
              sessionId: "sess-c3-gate",
              aspspName: "Mock Bank PL",
              aspspCountry: "PL",
              psuType: "personal",
              authorizedAt: "2026-03-01T10:00:00.000Z",
            }),
            "utf8",
          ),
        );
        const env = await seal(tx, privScope, connId, sessionBytes, { keyring });
        await tx.client.query(
          `INSERT INTO public.bank_connections (
             id, workspace_id, scope_id, owner_user_id, visibility,
             connected_by_user_id, provider, aspsp_name, aspsp_country, psu_type,
             status, valid_until,
             session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             $4::uuid, 'enable_banking', 'Mock Bank PL', 'PL', 'personal',
             'active', now() + interval '60 days',
             $5::uuid, $6::integer, $7::bytea, $8::bytea, $9::bytea
           )`,
          [
            connId,
            privScope.workspace_id,
            privScope.scope_id,
            privScope.owner_user_id,
            env.keyId,
            env.version,
            Buffer.from(env.nonce),
            Buffer.from(env.tag),
            Buffer.from(env.ciphertext),
          ],
        );
        await tx.client.query(
          `INSERT INTO public.bank_account_links (
             workspace_id, scope_id, owner_user_id, visibility,
             bank_connection_id, remote_account_uid, account_id,
             account_name, currency, active
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, 'remote-c3-acc', $5::uuid,
             'C3 Checking', 'PLN', true
           )`,
          [
            privScope.workspace_id,
            privScope.scope_id,
            privScope.owner_user_id,
            connId,
            accId,
          ],
        );
      },
      { pool: appPool },
    );

    const c3BankProvider = createEnableProvider({
      appId: crypto.randomUUID(),
      privateKeyPem: c3RsaKey,
      redirectUrl: `${baseUrl}/api/v1/banks/callback`,
      fetchImpl: async (input) => {
        const urlStr = typeof input === "string" ? input : String(input);
        const makeResp = (body: unknown) => ({
          status: 200,
          ok: true,
          headers: {
            get: (k: string) =>
              k.toLowerCase() === "content-type" ? "application/json" : null,
          },
          text: async () => JSON.stringify(body),
        });
        if (urlStr.includes("/balances")) {
          return makeResp({
            balances: [
              {
                balance_amount: { amount: "4500.00", currency: "PLN" },
                balance_type: "CLBD",
                reference_date: "2026-03-08",
              },
            ],
          });
        }
        return makeResp({
          transactions: [
            {
              entry_reference: "c3-sync-orlen-01",
              booking_date: "2026-03-08",
              value_date: "2026-03-08",
              status: "BOOK",
              credit_debit_indicator: "DBIT",
              transaction_amount: { amount: "150.00", currency: "PLN" },
              creditor: { name: "PKN ORLEN STACJA 99" },
              remittance_information: ["Paliwo"],
            },
            {
              entry_reference: "c3-sync-lidl-01",
              booking_date: "2026-03-08",
              value_date: "2026-03-08",
              status: "BOOK",
              credit_debit_indicator: "DBIT",
              transaction_amount: { amount: "88.00", currency: "PLN" },
              creditor: { name: "LIDL SKLEP 88" },
              remittance_information: ["Zakupy"],
            },
          ],
          continuation_key: null,
        });
      },
    });

    const c3SyncRes = await syncDetailed(
      userCtx,
      { id: connId, provider: ENABLE_BANKING_PROVIDER_ID },
      {
        pool: appPool,
        keyring,
        bankSyncProvider: c3BankProvider,
        now: () => new Date("2026-03-08T12:00:00.000Z"),
      },
    );
    expect(c3SyncRes.bookedCount).toBe(2);

    const syncRows = await adminPool.query<{
      source_id: string;
      category_id: string | null;
    }>(
      `SELECT source_id, category_id
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND source_id IN ('c3-sync-orlen-01', 'c3-sync-lidl-01')
       ORDER BY source_id ASC`,
      [user.workspaceId],
    );
    expect(syncRows.rows).toEqual([
      { source_id: "c3-sync-lidl-01", category_id: detachedCatId },
      { source_id: "c3-sync-orlen-01", category_id: null },
    ]);

    // -----------------------------------------------------------------------
    // Re-enable country_packs -> active managed starter rules match again!
    // -----------------------------------------------------------------------
    const reenableRes = await apiReq(user, "PUT", "/api/v1/preferences", {
      preset: "custom",
      enabledModules: ["budgets", "country_packs", "receipts_invoices"],
    });
    expect(reenableRes.statusCode).toBe(200);

    const postReenableRes = await apiReq(user, "POST", "/api/v1/transactions", {
      accountId: accId,
      bookedOn: "2026-03-09",
      amountMinor: "-2900",
      payee: "BIEDRONKA 909",
      title: "Managed resumed",
    });
    expect(postReenableRes.statusCode).toBe(201);
    const postReenableTx = (
      postReenableRes.json() as {
        transaction: { id: string; categoryId: string | null };
      }
    ).transaction;
    expect(postReenableTx.categoryId).toBe(managedGroceriesCatId);
  }, 60_000);

  it("keeps Polish starter checkbox unchecked by default, gates UI on preferences, and verifies all day0.rulePack keys and interpolation params in Rules.tsx and RulePack.tsx", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const plDay0 = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, "apps/web/src/locales/pl/day0.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const enDay0 = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, "apps/web/src/locales/en/day0.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;

    const resolveKey = (
      bundle: Record<string, unknown>,
      dotKey: string,
    ): string | undefined => {
      let cur: unknown = bundle;
      for (const part of dotKey.split(".")) {
        if (!cur || typeof cur !== "object" || Array.isArray(cur)) {
          return undefined;
        }
        cur = (cur as Record<string, unknown>)[part];
      }
      return typeof cur === "string" ? cur : undefined;
    };

    expect(resolveKey(plDay0, "day0.rulePack.optInLabel")).toBe(
      "Zastosuj gotowe reguły dla Polski",
    );
    expect(
      (resolveKey(enDay0, "day0.rulePack.optInLabel") ?? "").length,
    ).toBeGreaterThan(0);

    const rulePackUi = fs.readFileSync(
      path.join(repoRoot, "apps/web/src/features/RulePack.tsx"),
      "utf8",
    );
    const onboardingUi = fs.readFileSync(
      path.join(repoRoot, "apps/web/src/features/Onboarding.tsx"),
      "utf8",
    );
    const importUi = fs.readFileSync(
      path.join(repoRoot, "apps/web/src/features/Import.tsx"),
      "utf8",
    );
    const rulesUi = fs.readFileSync(
      path.join(repoRoot, "apps/web/src/features/Rules.tsx"),
      "utf8",
    );

    // Every t("day0.rulePack....") call in RulePack.tsx and Rules.tsx MUST resolve in EN & PL day0.json
    // AND pass every required {{token}} interpolation argument.
    const extractRulePackCalls = (source: string) => {
      const calls: Array<{ key: string; argsBody: string }> = [];
      const re = /\bt\(\s*"(day0\.rulePack\.[a-zA-Z0-9_.]+)"\s*(?:,\s*\{([\s\S]*?)\})?\s*\)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(source)) !== null) {
        calls.push({ key: m[1]!, argsBody: m[2] ?? "" });
      }
      return calls;
    };

    const allCalls = [
      ...extractRulePackCalls(rulePackUi),
      ...extractRulePackCalls(rulesUi),
    ];
    expect(allCalls.length).toBeGreaterThan(20);

    for (const call of allCalls) {
      const enVal = resolveKey(enDay0, call.key);
      const plVal = resolveKey(plDay0, call.key);
      expect(enVal, `Missing EN locale key: ${call.key}`).toBeDefined();
      expect(plVal, `Missing PL locale key: ${call.key}`).toBeDefined();
      const tokens = [...(enVal!.matchAll(/\{\{(\w+)\}\}/g))].map(
        (match) => match[1]!,
      );
      for (const token of tokens) {
        expect(
          call.argsBody,
          `Missing interpolation param "${token}" for key "${call.key}"`,
        ).toMatch(new RegExp(`\\b${token}\\b`));
      }
    }

    // Also verify dynamic status keys used via template literal in RulePack.tsx
    for (const status of ["not_installed", "active", "disabled", "partial"]) {
      expect(resolveKey(enDay0, `day0.rulePack.status.${status}`)).toBeDefined();
      expect(resolveKey(plDay0, `day0.rulePack.status.${status}`)).toBeDefined();
    }

    // Specific regression checks for Rules.tsx detach key & badges and preferences gating
    expect(rulesUi).toContain('t("day0.rulePack.detachRuleButton")');
    expect(rulesUi).not.toContain('t("day0.rulePack.detachButton")');
    expect(rulePackUi).toContain("/api/v1/preferences");
    expect(rulePackUi).toContain("isRulePackAvailableInPreferences");
    expect(importUi).toContain("/api/v1/preferences");
    expect(importUi).toContain("activeRulePackId");
    expect(rulesUi).toContain("/api/v1/preferences");
    expect(rulesUi).toContain("activeRulePackId");
    expect(onboardingUi).toContain("RulePack");

    assertM3v2Namespaces();
  });
});
