import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadWebLocaleBundle } from "../locales.js";
import { replayWealthDaysFromExport } from "../../apps/api/src/export.js";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import { syncIssueTermsCatalog } from "../../apps/api/src/bonds.js";
import { provision } from "../../apps/api/src/bootstrap.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { syncMacroSeriesToDb } from "../../apps/api/src/macro.js";
import { buildServer } from "../../apps/api/src/server.js";
import {
  createKeyring,
  open as openVaultEnvelope,
  rewrap,
  seal as sealVaultEnvelope,
} from "../../apps/api/src/vault.js";
import type {
  ExportManifestDto,
  NetWorthHistoryResponseDto,
  NetWorthPerformanceResponseDto,
} from "../../packages/contracts/src/http.js";
import { buildOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import type {
  Ctx,
  Day,
  Id,
  PriceProvider,
  Quote,
  Scope,
} from "../../packages/core/src/index.js";
import { loadVerifiedRepoMacroSnapshot } from "../../packages/country-packs/pl/macro.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  Uint8ArrayReader,
  TextWriter,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { upsertMarketQuote } from "../../packages/providers/src/fx.js";
import { quotes } from "../../packages/providers/src/quotes.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";
import roundtripFixture from "../fixtures/wealth-roundtrip.json" with { type: "json" };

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
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function unzipAllEntries(
  zipBytes: Uint8Array,
): Promise<Map<string, string>> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    const out = new Map<string, string>();
    for (const entry of entries) {
      if (entry.directory || !entry.getData) continue;
      out.set(entry.filename, await entry.getData(new TextWriter()));
    }
    return out;
  } finally {
    await reader.close();
  }
}

function collectLeafKeys(obj: Record<string, unknown>, prefix = ""): string[] {
  const keys: string[] = [];
  for (const k of Object.keys(obj).sort()) {
    const nextPath = prefix ? `${prefix}.${k}` : k;
    const v = obj[k];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, nextPath));
    } else {
      keys.push(nextPath);
    }
  }
  return keys;
}

function enumerateDays(from: Day, to: Day): Day[] {
  const out: Day[] = [];
  let cursor = Temporal.PlainDate.from(from);
  const end = Temporal.PlainDate.from(to);
  while (Temporal.PlainDate.compare(cursor, end) <= 0) {
    out.push(cursor.toString() as Day);
    cursor = cursor.add({ days: 1 });
  }
  return out;
}

function isWeekday(day: Day): boolean {
  const dow = Temporal.PlainDate.from(day).dayOfWeek;
  return dow >= 1 && dow <= 5;
}

function parseJsonRows(
  entries: ReadonlyMap<string, string>,
  filename: string,
): Array<Record<string, unknown>> {
  const raw = entries.get(filename);
  expect(raw).toBeDefined();
  const parsed = JSON.parse(raw!) as unknown;
  expect(Array.isArray(parsed)).toBe(true);
  return parsed as Array<Record<string, unknown>>;
}

function rowIds(rows: ReadonlyArray<Record<string, unknown>>): string[] {
  return rows.map((r) => String(r.id)).sort();
}

describe("M3-17 · Dashboard Wealth Integration, EN/PL Parity & Self-Hosting Documentation", () => {
  const rootDir = path.resolve(import.meta.dirname, "../..");

  it("verifies Dashboard.tsx renders net worth, TWR/XIRR performance, missing-data gaps gated cleanly behind investmentsModuleEnabled, with Tresorium tokens and 100% EN/PL parity", () => {
    const dashboardPath = path.join(
      rootDir,
      "apps/web/src/features/Dashboard.tsx",
    );
    const mainPath = path.join(rootDir, "apps/web/src/main.tsx");
    const dashboardSrc = fs.readFileSync(dashboardPath, "utf8");
    const mainSrc = fs.readFileSync(mainPath, "utf8");
    const enJson = loadWebLocaleBundle("en");
    const plJson = loadWebLocaleBundle("pl");

    // Dashboard passes investmentsModuleEnabled & wires wealth/performance fetch cleanly
    expect(mainSrc).toContain("investmentsModuleEnabled={investmentsEnabled}");
    expect(mainSrc).toContain('onOpenNetWorth={() => navigate("/net-worth")}');

    expect(dashboardSrc).toContain("/api/v1/net-worth/history");
    expect(dashboardSrc).toContain("/api/v1/net-worth/performance");
    expect(dashboardSrc).toContain("investmentsModuleEnabled");
    expect(dashboardSrc).toContain("AbortController");
    expect(dashboardSrc).toContain("extractApiErrorCode");
    expect(dashboardSrc).toContain("dashboard-net-worth");
    expect(dashboardSrc).toContain("dashboard-wealth-summary");
    expect(dashboardSrc).toContain("dashboard-performance-summary");
    expect(dashboardSrc).toContain("dashboard-missing-data-gaps");
    expect(dashboardSrc).toContain("MODULE_DISABLED");
    expect(dashboardSrc).toContain("groupedGapMap");
    expect(dashboardSrc).toContain("isWealthLoading");
    expect(dashboardSrc).toContain("isWealthError");

    // UI hygiene
    expect(dashboardSrc).not.toMatch(/\bstyle=/);
    expect(dashboardSrc).not.toMatch(
      /text-muted-foreground|destructive|text-primary|text-foreground/,
    );
    expect(dashboardSrc).not.toMatch(/\b(localStorage|sessionStorage|indexedDB)\b/);

    // Full EN <-> PL translation key parity
    expect(collectLeafKeys(enJson)).toEqual(collectLeafKeys(plJson));
  });

  it("verifies docs/self-hosting.md documents 2-container deployment, migrations 001-028, M1/M2->M3 upgrade, vault key rotation, wealth.v1 recovery, zero-secret mode & security boundaries", () => {
    const docPath = path.join(rootDir, "docs/self-hosting.md");
    expect(fs.existsSync(docPath)).toBe(true);
    const doc = fs.readFileSync(docPath, "utf8");

    expect(doc).toContain("postgres:18.7-alpine");
    expect(doc).toContain("**`postgres`**");
    expect(doc).toContain("compose.yaml");
    expect(doc).toContain("MASTER_ENCRYPTION_KEY_FILE");
    expect(doc).toContain("TRESORIUM_KEK_FILE");
    expect(doc).toContain("wealth.v1");
    expect(doc).toContain("001");
    expect(doc).toContain("028");
    expect(doc).toContain("investments_net_worth");
    expect(doc).toContain("TRESORIUM_KEK_JSON");
    expect(doc).toContain("rewrap");
    expect(doc).toContain("/api/v1/quotes/import-csv");
    expect(doc).toContain("twelve_data");
    expect(doc).toContain("coingecko");
    expect(doc).toContain("metalpriceapi");
    expect(doc).toContain("Control Plane");
    expect(doc).toContain("RLS");
  });
});

describe("M3-17 · Multi-Year (2023-2026) Round-Trip Reconciliation, Non-Redistributable Scrubbing, Clean Install/Upgrade, KEK Rotation & Zero-Secret Boot", () => {
  const origin = "http://localhost:3000";
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;

  let kekV1Secret: Buffer;
  let authKeySecret: Buffer;

  interface UserSession {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let ownerA: UserSession;
  let memberA: UserSession;
  let ownerB: UserSession;
  let wsAlphaId: Id;
  let wsBetaId: Id;
  let alphaOwnerCtx: Ctx;
  let alphaMemberCtx: Ctx;
  let betaOwnerCtx: Ctx;

  let controlPlaneCalls = 0;
  let originalFetch: typeof globalThis.fetch;

  async function signUpSession(name: string): Promise<UserSession> {
    const email = `m317-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `M317Pass!-${crypto.randomBytes(6).toString("hex")}`;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { name, email, password },
    });
    expect(res.statusCode).toBe(200);
    const jar = extractSetCookies(res.headers["set-cookie"]);
    const userId = (res.json() as { user: { id: string } }).user.id;
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [userId],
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
    return {
      userId,
      email,
      cookie: toCookieHeader(jar),
      csrfToken,
    };
  }

  function writeHeaders(
    user: UserSession,
    workspaceId: Id,
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": `m317-${crypto.randomUUID()}`,
      "content-type": "application/json",
    };
  }

  function readHeaders(
    user: UserSession,
    workspaceId: Id,
  ): Record<string, string> {
    return {
      cookie: user.cookie,
      "x-workspace-id": workspaceId,
    };
  }

  async function loadScope(
    workspaceId: Id,
    visibility: "shared" | "private",
    ownerUserId?: Id,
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
           WHERE workspace_id = $1::uuid AND visibility = $2::text AND owner_user_id = $3::uuid
           LIMIT 1`,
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
           WHERE workspace_id = $1::uuid AND visibility = $2::text
           LIMIT 1`,
          [workspaceId, visibility],
        );
    const row = res.rows[0];
    if (!row) {
      throw new Error(`Scope missing for ${workspaceId} (${visibility})`);
    }
    return {
      workspace_id: row.workspace_id,
      scope_id: row.id,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
    };
  }

  beforeAll(async () => {
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (
        url.includes("control-plane") ||
        url.includes("api.tresorium") ||
        url.includes("license.") ||
        url.includes("billing.")
      ) {
        controlPlaneCalls += 1;
        throw new Error(`Unexpected Control Plane outbound request: ${url}`);
      }
      return await originalFetch(input, init);
    }) as typeof globalThis.fetch;

    db = await createTestDatabase();
    // Clean install: migrations 001 -> 028
    await migrate({ connectionString: db.connectionString });

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );

    await syncIssueTermsCatalog(workerPool);
    const repoMacro = loadVerifiedRepoMacroSnapshot();
    await syncMacroSeriesToDb(workerPool, repoMacro.cpiObservations, {
      country: "PL",
      sourceSha256: repoMacro.cpiSha256,
      useWorkerRole: false,
    });
    await syncMacroSeriesToDb(workerPool, repoMacro.referenceObservations, {
      country: "PL",
      sourceSha256: repoMacro.referenceSha256,
      useWorkerRole: false,
    });

    kekV1Secret = crypto.randomBytes(32);
    authKeySecret = crypto.randomBytes(32);
    const keyringV1 = createKeyring({
      activeVersion: 1,
      keys: { 1: kekV1Secret },
      authKey: authKeySecret,
    });

    // Boot server strictly with ZERO provider secrets & ZERO external Control Plane
    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      workerPool,
      verifyMigrations: true,
      rateLimit: false,
      keyring: keyringV1,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring: keyringV1,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });
    await app.ready();

    ownerA = await signUpSession("Alpha Owner");
    memberA = await signUpSession("Alpha Member");
    ownerB = await signUpSession("Beta Owner");

    const hhA = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: roundtripFixture.workspaceAlpha.name,
        baseCurrency: roundtripFixture.workspaceAlpha.baseCurrency,
        timezone: roundtripFixture.workspaceAlpha.timezone,
        country: roundtripFixture.workspaceAlpha.country,
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsAlphaId = hhA.workspace.id;
    alphaOwnerCtx = hhA.ctx;

    const inv = await invite(alphaOwnerCtx, memberA.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accInv = await acceptInvite(memberA.userId, inv, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    alphaMemberCtx = {
      workspace_id: wsAlphaId,
      user_id: memberA.userId,
      role: accInv.role,
    };

    const hhB = await createHouseholdWorkspace(
      ownerB.userId,
      {
        name: roundtripFixture.workspaceBeta.name,
        baseCurrency: roundtripFixture.workspaceBeta.baseCurrency,
        timezone: roundtripFixture.workspaceBeta.timezone,
        country: roundtripFixture.workspaceBeta.country,
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsBetaId = hhB.workspace.id;
    betaOwnerCtx = hhB.ctx;
  }, 90_000);

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it(
    "replays 2023-2026 wealth (incl. 2024-02-29) identically from wealth.v1 export, scrubs non-redistributable prices, preserves RLS isolation, survives module toggle without erasure, and performs 0 Control Plane calls",
    async () => {
      // 1. Health & OpenAPI contract parity under zero provider secrets
      const healthRes = await app.inject({
        method: "GET",
        url: "/health/ready",
      });
      expect(healthRes.statusCode).toBe(200);

      const oapiRes = await app.inject({
        method: "GET",
        url: "/api/v1/openapi.json",
        headers: readHeaders(ownerA, wsAlphaId),
      });
      expect(oapiRes.statusCode).toBe(200);
      const staticDoc = buildOpenApiDocument();
      const liveDoc = oapiRes.json() as { paths: Record<string, unknown> };
      expect(Object.keys(liveDoc.paths).sort()).toEqual(
        Object.keys(staticDoc.paths).sort(),
      );

      // 2. Enable investments_net_worth on both Alpha & Beta and update Alpha preferences
      for (const [sess, wsId] of [
        [ownerA, wsAlphaId],
        [ownerB, wsBetaId],
      ] as const) {
        const modRes = await app.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: writeHeaders(sess, wsId),
          payload: { enabledModules: ["investments_net_worth", "household"] },
        });
        expect(modRes.statusCode).toBe(200);
      }

      const prefRes = await app.inject({
        method: "PUT",
        url: "/api/v1/preferences",
        headers: writeHeaders(ownerA, wsAlphaId),
        payload: {
          ...roundtripFixture.workspaceAlpha.preferences,
        },
      });
      expect(prefRes.statusCode).toBe(200);

      // 3. Seed Alpha accounts, transactions, transfers, portfolios, trades, lots, dividends, crypto, metals, properties, appraisals, loans, installments, bonds, contributions
      const alphaAccounts = new Map<string, string>();
      const ownerPrivateAccountIds = new Set<string>();
      const ownerPrivateTxIds = new Set<string>();
      const memberPrivateAccountIds = new Set<string>();
      const memberPrivateTxIds = new Set<string>();
      const betaAccountIds = new Set<string>();

      for (const acc of roundtripFixture.workspaceAlpha.accounts) {
        const actor = acc.ownerRole === "member" ? memberA : ownerA;
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/accounts",
          headers: writeHeaders(actor, wsAlphaId),
          payload: {
            name: acc.name,
            kind: acc.kind,
            currency: acc.currency,
            visibility: acc.visibility,
            openingBalanceMinor: acc.openingBalanceMinor,
            openingBalanceOn: acc.openingBalanceOn,
          },
        });
        expect(res.statusCode).toBe(201);
        const accId = (res.json() as { account: { id: string } }).account.id;
        alphaAccounts.set(acc.key, accId);
        if (acc.visibility === "private") {
          if (acc.ownerRole === "member") memberPrivateAccountIds.add(accId);
          else ownerPrivateAccountIds.add(accId);
        }
      }

      for (const txDef of roundtripFixture.workspaceAlpha.transactions) {
        const actor = txDef.ownerRole === "member" ? memberA : ownerA;
        const accountId = alphaAccounts.get(txDef.accountKey)!;
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/transactions",
          headers: writeHeaders(actor, wsAlphaId),
          payload: {
            accountId,
            bookedOn: txDef.bookedOn,
            amountMinor: txDef.amountMinor,
            payee: txDef.payee,
            title: txDef.title,
          },
        });
        expect(res.statusCode).toBe(201);
        const txId = (res.json() as { transaction: { id: string } }).transaction.id;
        if (txDef.accountKey === "alpha_owner_private") {
          ownerPrivateTxIds.add(txId);
        }
        if (txDef.accountKey === "alpha_member_private") {
          memberPrivateTxIds.add(txId);
        }
      }

      for (const trf of roundtripFixture.workspaceAlpha.internalTransfers) {
        const fromAcc = alphaAccounts.get(trf.fromAccountKey)!;
        const toAcc = alphaAccounts.get(trf.toAccountKey)!;
        const outRes = await app.inject({
          method: "POST",
          url: "/api/v1/transactions",
          headers: writeHeaders(ownerA, wsAlphaId),
          payload: {
            accountId: fromAcc,
            bookedOn: trf.bookedOn,
            amountMinor: `-${trf.amountMinor}`,
            payee: "Own Savings Transfer",
            title: trf.title,
          },
        });
        expect(outRes.statusCode).toBe(201);
        const inRes = await app.inject({
          method: "POST",
          url: "/api/v1/transactions",
          headers: writeHeaders(ownerA, wsAlphaId),
          payload: {
            accountId: toAcc,
            bookedOn: trf.bookedOn,
            amountMinor: trf.amountMinor,
            payee: "Own Checking Transfer",
            title: trf.title,
          },
        });
        expect(inRes.statusCode).toBe(201);

        const pairRes = await app.inject({
          method: "POST",
          url: "/api/v1/transfers/pair",
          headers: writeHeaders(ownerA, wsAlphaId),
          payload: {
            leftTransactionId: (outRes.json() as { transaction: { id: string } })
              .transaction.id,
            rightTransactionId: (inRes.json() as { transaction: { id: string } })
              .transaction.id,
          },
        });
        expect(pairRes.statusCode).toBe(201);
      }

      const alphaPortfolios = new Map<string, string>();
      const memberPrivatePortfolioIds = new Set<string>();
      for (const pf of roundtripFixture.workspaceAlpha.portfolios) {
        const actor = pf.ownerRole === "member" ? memberA : ownerA;
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/portfolios",
          headers: writeHeaders(actor, wsAlphaId),
          payload: {
            name: pf.name,
            taxWrapper: pf.taxWrapper,
            assetClass: pf.assetClass,
            currency: pf.currency,
            visibility: pf.visibility,
            ...(pf.settlementAccountKey
              ? { settlementAccountId: alphaAccounts.get(pf.settlementAccountKey) }
              : {}),
          },
        });
        expect(res.statusCode).toBe(201);
        const pfId = (res.json() as { portfolio: { id: string } }).portfolio.id;
        alphaPortfolios.set(pf.key, pfId);
        if (pf.ownerRole === "member") memberPrivatePortfolioIds.add(pfId);
      }

      const instrumentIdsBySymbol = new Map<string, string>();
      const memberPrivateTradeIds = new Set<string>();
      for (const tr of roundtripFixture.workspaceAlpha.trades) {
        const actor = tr.ownerRole === "member" ? memberA : ownerA;
        const pfId = alphaPortfolios.get(tr.portfolioKey)!;
        const knownInstId = instrumentIdsBySymbol.get(tr.instrument.symbol);
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/trades",
          headers: writeHeaders(actor, wsAlphaId),
          payload: {
            portfolioId: pfId,
            ...(knownInstId
              ? { instrumentId: knownInstId }
              : { instrument: tr.instrument }),
            kind: tr.kind,
            occurredAt: tr.occurredAt,
            taxDay: tr.taxDay,
            quantity: tr.quantity,
            gross: tr.gross,
            fee: tr.fee,
            ...(tr.settlementAccountKey
              ? {
                  settlementAccountId: alphaAccounts.get(
                    tr.settlementAccountKey,
                  ),
                  postCashMovement: Boolean(tr.postCashMovement),
                }
              : {}),
          },
        });
        expect(res.statusCode).toBe(201);
        const trBody = res.json() as {
          trade: { id: string; instrumentId: string };
        };
        instrumentIdsBySymbol.set(tr.instrument.symbol, trBody.trade.instrumentId);
        if (tr.ownerRole === "member") memberPrivateTradeIds.add(trBody.trade.id);
      }

      // Compute FIFO lots & matches on Alpha IKE portfolio
      const recomputeRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${alphaPortfolios.get("alpha_shared_ike")}/lots/recompute`,
        headers: writeHeaders(ownerA, wsAlphaId),
        payload: {},
      });
      expect(recomputeRes.statusCode).toBe(200);

      // Seed redistributable NBP FX + Gold fixing + CSV market quotes FIRST (dividend on 2024-05-15 needs USD/PLN FX!)
      for (const anchor of roundtripFixture.referenceSeries.fxAnchors) {
        const [fromCcy, toCcy] = anchor.pair.split("/") as [string, string];
        const days = enumerateDays(anchor.from as Day, anchor.to as Day);
        const valuesSql: string[] = [];
        const params: unknown[] = [];
        let idx = 1;
        for (const day of days) {
          valuesSql.push(
            `('nbp:a', $${idx++}, 'public', $${idx++}, '', $${idx++}, $${idx++}::date, $${idx++}::timestamptz, 'fixing', '1day', $${idx++}::numeric(78,0), $${idx++}::numeric(78,0), 1, true, now())`,
            `('nbp_table_a', $${idx++}, 'public', $${idx++}, '', $${idx++}, $${idx++}::date, $${idx++}::timestamptz, 'fixing', '1day', $${idx++}::numeric(78,0), $${idx++}::numeric(78,0), 1, true, now())`,
          );
          params.push(
            `${day.slice(-2)}/${anchor.tablePrefix}`,
            `${fromCcy}/${toCcy}`,
            toCcy,
            day,
            `${day}T12:00:00.000Z`,
            anchor.n,
            anchor.d,
            `${day.slice(-2)}/${anchor.tablePrefix}`,
            fromCcy,
            toCcy,
            day,
            `${day}T12:00:00.000Z`,
            anchor.n,
            anchor.d,
          );
        }
        await workerPool.query(
          `INSERT INTO public.market_quotes (
             source, table_number, license_tier, instrument, mic, currency,
             effective_day, quoted_at, basis, interval, value_n, value_d,
             revision, is_current, fetched_at
           )
           VALUES ${valuesSql.join(",")}
           ON CONFLICT (source, license_tier, instrument, mic, currency, basis, interval, effective_day)
           WHERE is_current = true AND interval = '1day'
           DO NOTHING`,
          params,
        );
      }

      for (const anchor of roundtripFixture.referenceSeries.goldAnchors) {
        const days = enumerateDays(anchor.from as Day, anchor.to as Day);
        const valuesSql: string[] = [];
        const params: unknown[] = [];
        let idx = 1;
        for (const day of days) {
          valuesSql.push(
            `('nbp:gold', $${idx++}, 'public', 'metal:XAU', '', 'PLN', $${idx++}::date, $${idx++}::timestamptz, 'fixing', '1day', $${idx++}::numeric(78,0), $${idx++}::numeric(78,0), 1, true, now())`,
          );
          params.push(
            `GOLD/${day}`,
            day,
            `${day}T12:00:00.000Z`,
            anchor.n,
            anchor.d,
          );
        }
        await workerPool.query(
          `INSERT INTO public.market_quotes (
             source, table_number, license_tier, instrument, mic, currency,
             effective_day, quoted_at, basis, interval, value_n, value_d,
             revision, is_current, fetched_at
           )
           VALUES ${valuesSql.join(",")}
           ON CONFLICT (source, license_tier, instrument, mic, currency, basis, interval, effective_day)
           WHERE is_current = true AND interval = '1day'
           DO NOTHING`,
          params,
        );
      }

      // Import manual_csv EOD quotes via HTTP in chunks (keeping weekends out for equities -> tests carry-forward & leap day 2024-02-29!)
      for (const instCfg of roundtripFixture.referenceSeries.csvInstruments) {
        const isCrypto = instCfg.instrument.startsWith("crypto:");
        const lines: string[] = [];
        for (const phase of instCfg.phases) {
          for (const day of enumerateDays(phase.from as Day, phase.to as Day)) {
            if (!isCrypto && !isWeekday(day)) continue;
            // Deliberately skip 2025-11-12 for ETFPL to test deterministic gap parity & dashboard gap display
            if (instCfg.instrument === "equity:XWAR:ETFPL" && day === "2025-11-12") {
              continue;
            }
            lines.push(
              `${day},${instCfg.instrument},${instCfg.currency},${phase.decimalPrice},raw`,
            );
          }
        }
        for (let i = 0; i < lines.length; i += 400) {
          const chunk = lines.slice(i, i + 400);
          const csvText = `day,instrument,currency,price,basis\n${chunk.join("\n")}\n`;
          const impRes = await app.inject({
            method: "POST",
            url: "/api/v1/quotes/import-csv",
            headers: writeHeaders(ownerA, wsAlphaId),
            payload: { csvText, visibility: "shared" },
          });
          expect(impRes.statusCode).toBe(201);
        }
      }

      // Dividend on US500 (uses NBP Table A USD/PLN from 2024-05-14)
      for (const div of roundtripFixture.workspaceAlpha.dividends) {
        const divRes = await app.inject({
          method: "POST",
          url: `/api/v1/portfolios/${alphaPortfolios.get(div.portfolioKey)}/dividends`,
          headers: writeHeaders(ownerA, wsAlphaId),
          payload: {
            instrumentId: instrumentIdsBySymbol.get(div.instrumentSymbol),
            country: div.country,
            payDay: div.payDay,
            gross: div.gross,
            withheld: div.withheld,
            fee: div.fee,
          },
        });
        expect(divRes.statusCode).toBe(201);
      }

      // Crypto wallets + observations (never backdated onto 2024-02-29)
      const alphaSharedScope = await loadScope(wsAlphaId, "shared");
      const alphaMemberPrivateScope = await loadScope(
        wsAlphaId,
        "private",
        memberA.userId,
      );
      const memberPrivateWalletIds = new Set<string>();
      for (const wallet of roundtripFixture.workspaceAlpha.cryptoWallets) {
        const actor = wallet.ownerRole === "member" ? memberA : ownerA;
        const wRes = await app.inject({
          method: "POST",
          url: "/api/v1/crypto/addresses",
          headers: writeHeaders(actor, wsAlphaId),
          payload: {
            visibility: wallet.visibility,
            chain: wallet.chain,
            address: wallet.address,
            label: wallet.label,
            acknowledgeProviderDisclosure: true,
            fetchInitialBalance: false,
          },
        });
        expect(wRes.statusCode).toBe(201);
        const addrId = (wRes.json() as { address: { id: string } }).address.id;
        if (wallet.ownerRole === "member") {
          memberPrivateWalletIds.add(addrId);
        }
        const ctx = wallet.ownerRole === "member" ? alphaMemberCtx : alphaOwnerCtx;
        const sc =
          wallet.ownerRole === "member"
            ? alphaMemberPrivateScope
            : alphaSharedScope;
        await withScope(
          ctx,
          async (tx) => {
            for (const obs of wallet.observations) {
              await tx.client.query(
                `INSERT INTO public.crypto_balance_observations (
                   workspace_id, scope_id, owner_user_id, visibility,
                   address_id, chain, coingecko_id, observed_at, atoms, scale, provider
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::text, 'bitcoin', $7::timestamptz, $8::numeric(78,0), $9::smallint, $10::text)`,
                [
                  sc.workspace_id,
                  sc.scope_id,
                  sc.owner_user_id,
                  sc.visibility,
                  addrId,
                  wallet.chain,
                  obs.observedAt,
                  obs.atoms,
                  obs.scale,
                  obs.provider,
                ],
              );
            }
          },
          { pool: appPool },
        );
      }

      for (const mc of roundtripFixture.workspaceAlpha.manualCrypto) {
        const mcRes = await app.inject({
          method: "POST",
          url: "/api/v1/crypto/manual-positions",
          headers: writeHeaders(ownerA, wsAlphaId),
          payload: {
            visibility: mc.visibility,
            chain: mc.chain,
            coingeckoId: mc.coingeckoId,
            symbol: mc.symbol,
            tradeKind: mc.tradeKind,
            quantity: mc.quantity,
            costBasis: mc.costBasis,
            acquiredAt: mc.acquiredAt,
            taxDay: mc.taxDay,
          },
        });
        expect(mcRes.statusCode).toBe(201);
      }

      for (const ml of roundtripFixture.workspaceAlpha.metalLots) {
        const mlRes = await app.inject({
          method: "POST",
          url: "/api/v1/metals/lots",
          headers: writeHeaders(ownerA, wsAlphaId),
          payload: {
            visibility: ml.visibility,
            metalCode: ml.metalCode,
            name: ml.name,
            form: ml.form,
            units: ml.units,
            grossWeight: ml.grossWeight,
            grossUnit: ml.grossUnit,
            purityPerMille: ml.purityPerMille,
            acquiredOn: ml.acquiredOn,
            cost: ml.cost,
            spreadBps: ml.spreadBps,
          },
        });
        expect(mlRes.statusCode).toBe(201);
      }

      const alphaProps = new Map<string, string>();
      for (const prop of roundtripFixture.workspaceAlpha.properties) {
        const pRes = await app.inject({
          method: "POST",
          url: "/api/v1/assets/properties",
          headers: writeHeaders(ownerA, wsAlphaId),
          payload: {
            visibility: prop.visibility,
            assetKind: prop.assetKind,
            name: prop.name,
            currency: prop.currency,
            acquiredOn: prop.acquiredOn,
            acquisitionCostMinor: prop.acquisitionCostMinor,
          },
        });
        expect(pRes.statusCode).toBe(201);
        const propId = (pRes.json() as { property: { id: string } }).property.id;
        alphaProps.set(prop.key, propId);
        for (const appr of prop.appraisals) {
          const apRes = await app.inject({
            method: "POST",
            url: `/api/v1/assets/properties/${propId}/appraisals`,
            headers: writeHeaders(ownerA, wsAlphaId),
            payload: appr,
          });
          expect(apRes.statusCode).toBe(201);
        }
      }

      for (const ln of roundtripFixture.workspaceAlpha.loans) {
        const lRes = await app.inject({
          method: "POST",
          url: "/api/v1/assets/loans",
          headers: writeHeaders(ownerA, wsAlphaId),
          payload: {
            visibility: ln.visibility,
            propertyId: alphaProps.get(ln.propertyKey),
            name: ln.name,
            loanKind: ln.loanKind,
            currency: ln.currency,
            principalMinor: ln.principalMinor,
            annualRateBps: ln.annualRateBps,
            termMonths: ln.termMonths,
            prepaymentMode: ln.prepaymentMode,
            startedOn: ln.startedOn,
          },
        });
        expect(lRes.statusCode).toBe(201);
        const loanId = (lRes.json() as { loan: { id: string } }).loan.id;
        for (const inst of ln.installments) {
          const instRes = await app.inject({
            method: "POST",
            url: `/api/v1/assets/loans/${loanId}/installments`,
            headers: writeHeaders(ownerA, wsAlphaId),
            payload: inst,
          });
          expect(instRes.statusCode).toBe(201);
        }
      }

      for (const bd of roundtripFixture.workspaceAlpha.bonds) {
        const bRes = await app.inject({
          method: "POST",
          url: "/api/v1/bonds/positions",
          headers: writeHeaders(ownerA, wsAlphaId),
          payload: bd,
        });
        expect(bRes.statusCode).toBe(201);
      }

      const ownerPrivateContributionIds = new Set<string>();
      const memberPrivateContributionIds = new Set<string>();
      for (const ct of roundtripFixture.workspaceAlpha.contributions) {
        const actor = ct.ownerRole === "member" ? memberA : ownerA;
        const cRes = await app.inject({
          method: "POST",
          url: "/api/v1/retirement/contributions",
          headers: writeHeaders(actor, wsAlphaId),
          payload: {
            visibility: ct.visibility,
            kind: ct.kind,
            year: ct.year,
            employmentProfile: ct.employmentProfile,
            party: ct.party,
            paidMinor: ct.paidMinor,
            currency: ct.currency,
            occurredOn: ct.occurredOn,
            source: ct.source,
            ...(ct.notes ? { notes: ct.notes } : {}),
          },
        });
        expect(cRes.statusCode).toBe(201);
        const cId = (cRes.json() as { contribution: { id: string } }).contribution
          .id;
        if (ct.ownerRole === "member") memberPrivateContributionIds.add(cId);
        else ownerPrivateContributionIds.add(cId);
      }

      // 4. Seed Workspace Beta isolated accounts, trades & commercial BYOK quote canary
      const betaAccRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: writeHeaders(ownerB, wsBetaId),
        payload: roundtripFixture.workspaceBeta.account,
      });
      expect(betaAccRes.statusCode).toBe(201);
      betaAccountIds.add((betaAccRes.json() as { account: { id: string } }).account.id);

      const betaPfRes = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: writeHeaders(ownerB, wsBetaId),
        payload: roundtripFixture.workspaceBeta.portfolio,
      });
      expect(betaPfRes.statusCode).toBe(201);
      const betaPfId = (betaPfRes.json() as { portfolio: { id: string } }).portfolio.id;

      const betaTradeRes = await app.inject({
        method: "POST",
        url: "/api/v1/trades",
        headers: writeHeaders(ownerB, wsBetaId),
        payload: {
          portfolioId: betaPfId,
          ...roundtripFixture.workspaceBeta.trade,
        },
      });
      expect(betaTradeRes.statusCode).toBe(201);

      const betaSharedScope = await loadScope(wsBetaId, "shared");
      const betaByok = roundtripFixture.workspaceBeta.nonRedistributableByokCanary;
      const makeStaticProvider = (
        src: string,
        valueN: string,
        valueD: string,
      ): PriceProvider => ({
        async spot() {
          throw new Error("unused");
        },
        async history(instrument, currency, from): Promise<Quote[]> {
          return [
            {
              instrument,
              currency,
              value: { n: BigInt(valueN), d: BigInt(valueD) },
              at: `${from}T17:00:00.000Z`,
              source: src,
              basis: "raw",
            },
          ];
        },
      });

      await quotes(
        makeStaticProvider(betaByok.source, betaByok.valueN, betaByok.valueD),
        betaByok.instrument,
        betaByok.currency as "EUR",
        betaByok.effectiveDay as Day,
        betaByok.effectiveDay as Day,
        {
          source: betaByok.source,
          mic: betaByok.mic,
          basis: "raw",
          now: () => "2026-03-16T00:00:00.000Z",
          byok: {
            scope: betaSharedScope,
            ctx: betaOwnerCtx,
            pool: appPool,
            keyFingerprint: crypto
              .createHash("sha256")
              .update("beta-byok-key")
              .digest("hex"),
          },
        },
      );

      // Seed Alpha's commercial non-redistributable market_quotes & byok_market_quotes canaries
      for (const canary of roundtripFixture.referenceSeries
        .nonRedistributableCanaries) {
        if (canary.table === "market_quotes") {
          await workerPool.query(
            `INSERT INTO public.market_quotes (
               source, license_tier, instrument, mic, currency,
               effective_day, quoted_at, basis, interval, value_n, value_d,
               revision, is_current, fetched_at
             )
             VALUES ($1, $2, $3, $4, $5, $6::date, $7::timestamptz, 'raw', '1day', $8::numeric(78,0), $9::numeric(78,0), 1, true, now())
             ON CONFLICT DO NOTHING`,
            [
              canary.source,
              canary.licenseTier,
              canary.instrument,
              canary.mic,
              canary.currency,
              canary.effectiveDay,
              `${canary.effectiveDay}T17:00:00.000Z`,
              canary.valueN,
              canary.valueD,
            ],
          );
        } else {
          await quotes(
            makeStaticProvider(canary.source, canary.valueN, canary.valueD),
            canary.instrument,
            canary.currency as "USD",
            canary.effectiveDay as Day,
            canary.effectiveDay as Day,
            {
              source: canary.source,
              mic: canary.mic,
              basis: "raw",
              now: () => "2026-03-16T00:00:00.000Z",
              byok: {
                scope: alphaSharedScope,
                ctx: alphaOwnerCtx,
                pool: appPool,
                keyFingerprint: crypto
                  .createHash("sha256")
                  .update("alpha-byok-key")
                  .digest("hex"),
              },
            },
          );
        }
      }

      // Seed archived CHF account + fx_snapshots fallback row (zero CHF market_quotes) + non-1day quote isolation canary
      const chfAccRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: writeHeaders(ownerA, wsAlphaId),
        payload: {
          name: "Alpha Archived CHF Reserve",
          kind: "savings",
          currency: "CHF",
          visibility: "shared",
          openingBalanceMinor: "100000",
          openingBalanceOn: "2024-01-01",
        },
      });
      expect(chfAccRes.statusCode).toBe(201);
      const chfAccId = (chfAccRes.json() as { account: { id: string } }).account.id;
      const archChfRes = await app.inject({
        method: "POST",
        url: `/api/v1/accounts/${chfAccId}/archive`,
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "x-workspace-id": wsAlphaId,
          "idempotency-key": `m317-arch-${crypto.randomUUID()}`,
        },
      });
      expect(archChfRes.statusCode).toBe(200);

      await withScope(
        alphaOwnerCtx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.fx_snapshots (
               workspace_id, scope_id, owner_user_id, visibility,
               source, table_number, effective_day, requested_day,
               mode, basis, from_currency, to_currency,
               rate_n, rate_d, source_minor, base_minor, quoted_at
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               'nbp:a', '001/A/NBP/2024', '2024-01-01', '2024-01-01',
               'live', 'fixing', 'CHF', 'PLN',
               45000, 10000, 100000, 450000, '2024-01-01T12:00:00.000Z'
             )`,
            [
              alphaSharedScope.workspace_id,
              alphaSharedScope.scope_id,
              alphaSharedScope.owner_user_id,
            ],
          );
        },
        { pool: appPool },
      );

      await workerPool.query(
        `INSERT INTO public.market_quotes (
           source, license_tier, instrument, mic, currency,
           effective_day, quoted_at, basis, interval, value_n, value_d,
           revision, is_current, fetched_at
         )
         VALUES (
           'manual', 'public', 'equity:XWAR:ETFPL', 'XWAR', 'PLN',
           '2025-10-01', '2025-10-01T12:00:00.000Z', 'raw', '1h',
           818181818, 1, 9, true, now()
         )
         ON CONFLICT DO NOTHING`,
      );

      // 5. Run 2023-2026 backfill + publish in Alpha (benchmark total round-trip runtime)
      const perfStart = performance.now();
      const bfRes = await app.inject({
        method: "POST",
        url: "/api/v1/net-worth/backfill",
        headers: writeHeaders(ownerA, wsAlphaId),
        payload: {
          view: "all",
          from: roundtripFixture.range.from,
          to: roundtripFixture.range.to,
          baseCurrency: "PLN",
          publish: true,
        },
      });
      expect(bfRes.statusCode).toBe(200);

      const memberBfRes = await app.inject({
        method: "POST",
        url: "/api/v1/net-worth/backfill",
        headers: writeHeaders(memberA, wsAlphaId),
        payload: {
          view: "mine",
          from: roundtripFixture.range.from,
          to: roundtripFixture.range.to,
          baseCurrency: "PLN",
          publish: true,
        },
      });
      expect(memberBfRes.statusCode).toBe(200);

      const historyBeforeRes = await app.inject({
        method: "GET",
        url: `/api/v1/net-worth/history?view=all&from=${roundtripFixture.range.from}&to=${roundtripFixture.range.to}&baseCurrency=PLN`,
        headers: readHeaders(ownerA, wsAlphaId),
      });
      expect(historyBeforeRes.statusCode).toBe(200);
      const historyBefore = historyBeforeRes.json() as NetWorthHistoryResponseDto;
      const originalDays = historyBefore.days;
      expect(originalDays).toHaveLength(1170);

      const leapPoint = originalDays.find(
        (d) => d.day === roundtripFixture.range.leapDay,
      );
      expect(leapPoint).toBeDefined();
      expect(leapPoint!.walletMinor).toBeNull(); // BTC never backdated onto 2024-02-29
      expect(BigInt(leapPoint!.propertyMinor)).toBe(62000000n); // 2024-02-01 appraisal
      expect(BigInt(leapPoint!.bondsMinor)).toBeGreaterThan(500000n); // COI1226 bond active on leap day

      const perfBeforeRes = await app.inject({
        method: "GET",
        url: `/api/v1/net-worth/performance?view=all&from=${roundtripFixture.range.from}&to=${roundtripFixture.range.to}&baseCurrency=PLN`,
        headers: readHeaders(ownerA, wsAlphaId),
      });
      expect(perfBeforeRes.statusCode).toBe(200);
      const perfBefore = perfBeforeRes.json() as NetWorthPerformanceResponseDto;
      expect(perfBefore.from).toBe(roundtripFixture.range.from);
      expect(perfBefore.to).toBe(roundtripFixture.range.to);
      expect(perfBefore.incompleteDaysCount).toBeGreaterThanOrEqual(1);

      // 6. Disable investments_net_worth -> 403 MODULE_DISABLED, then re-enable with ZERO erasure!
      const disableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: writeHeaders(ownerA, wsAlphaId),
        payload: { enabledModules: ["household"] },
      });
      expect(disableRes.statusCode).toBe(200);

      for (const pathUrl of [
        `/api/v1/net-worth/history?view=all`,
        `/api/v1/net-worth/performance?view=all`,
      ]) {
        const blocked = await app.inject({
          method: "GET",
          url: pathUrl,
          headers: readHeaders(ownerA, wsAlphaId),
        });
        expect(blocked.statusCode).toBe(403);
        expect((blocked.json() as { code: string }).code).toBe("MODULE_DISABLED");
      }

      const reenableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: writeHeaders(ownerA, wsAlphaId),
        payload: { enabledModules: ["investments_net_worth", "household"] },
      });
      expect(reenableRes.statusCode).toBe(200);

      const historyAfterRes = await app.inject({
        method: "GET",
        url: `/api/v1/net-worth/history?view=all&from=${roundtripFixture.range.from}&to=${roundtripFixture.range.to}&baseCurrency=PLN`,
        headers: readHeaders(ownerA, wsAlphaId),
      });
      expect(historyAfterRes.statusCode).toBe(200);
      expect((historyAfterRes.json() as NetWorthHistoryResponseDto).days).toEqual(
        originalDays,
      );

      // 7. Export ZIP with wealth.v1 manifest for ownerA (view=all)
      const exportOwnerRes = await app.inject({
        method: "GET",
        url: "/api/v1/export?view=all",
        headers: readHeaders(ownerA, wsAlphaId),
      });
      expect(exportOwnerRes.statusCode).toBe(200);
      const ownerEntries = await unzipAllEntries(exportOwnerRes.rawPayload);
      const allOwnerText = [...ownerEntries.entries()]
        .map(([name, text]) => `${name}:\n${text}`)
        .join("\n");

      // Zero leakage of Beta workspace or Alpha member's private rows!
      for (const canary of [
        "MEMBER_PRIVATE_ACCOUNT_CANARY",
        "MEMBER_PRIVATE_PAYEE_CANARY",
        "MEMBER_PRIVATE_BROKER_CANARY",
        "MEMBER_PRIVATE_EQUITY_CANARY",
        "MEMBER_PRIVATE_WALLET_CANARY",
        "MEMBER_PRIVATE_CONTRIBUTION_CANARY",
        "BETA_WORKSPACE_ACCOUNT_CANARY",
        "BETA_WORKSPACE_BROKER_CANARY",
        "BETAEQ",
        "equity:XETR:BETAONLY",
        betaByok.valueN,
        ...memberPrivateAccountIds,
        ...memberPrivateTxIds,
        ...memberPrivatePortfolioIds,
        ...memberPrivateTradeIds,
        ...memberPrivateWalletIds,
        ...memberPrivateContributionIds,
        ...betaAccountIds,
      ]) {
        expect(allOwnerText).not.toContain(canary);
      }

      // Own private IDs exact equality check on accounts, transactions, contributions
      const exportedOwnerAccIds = new Set(
        rowIds(parseJsonRows(ownerEntries, "accounts.json")).filter((id) =>
          ownerPrivateAccountIds.has(id),
        ),
      );
      expect([...exportedOwnerAccIds].sort()).toEqual(
        [...ownerPrivateAccountIds].sort(),
      );

      const exportedOwnerTxIds = new Set(
        rowIds(parseJsonRows(ownerEntries, "transactions.json")).filter((id) =>
          ownerPrivateTxIds.has(id),
        ),
      );
      expect([...exportedOwnerTxIds].sort()).toEqual(
        [...ownerPrivateTxIds].sort(),
      );

      const exportedOwnerContribIds = new Set(
        rowIds(parseJsonRows(ownerEntries, "contributions.json")).filter((id) =>
          ownerPrivateContributionIds.has(id),
        ),
      );
      expect([...exportedOwnerContribIds].sort()).toEqual(
        [...ownerPrivateContributionIds].sort(),
      );

      // Member export gets Member private rows and ZERO Owner private rows
      const exportMemberRes = await app.inject({
        method: "GET",
        url: "/api/v1/export?view=all",
        headers: readHeaders(memberA, wsAlphaId),
      });
      expect(exportMemberRes.statusCode).toBe(200);
      const memberEntries = await unzipAllEntries(exportMemberRes.rawPayload);
      const allMemberText = [...memberEntries.values()].join("\n");
      for (const ownerOnly of [
        "OWNER_PRIVATE_CHECK_CANARY",
        "OWNER_PRIVATE_PAYEE_CANARY",
        ...ownerPrivateAccountIds,
        ...ownerPrivateTxIds,
        ...ownerPrivateContributionIds,
      ]) {
        expect(allMemberText).not.toContain(ownerOnly);
      }
      expect(
        rowIds(parseJsonRows(memberEntries, "accounts.json")).filter((id) =>
          memberPrivateAccountIds.has(id),
        ),
      ).toEqual([...memberPrivateAccountIds].sort());

      // Non-redistributable commercial quote raw prices AND non-1day quotes MUST NEVER pollute export!
      for (const canary of roundtripFixture.referenceSeries
        .nonRedistributableCanaries) {
        expect(allOwnerText).not.toContain(canary.sentinelRawText);
      }
      expect(allOwnerText).not.toContain("818181818");

      // Inspect wealth.v1 manifest metadata & recovery instructions
      const manifestRaw = ownerEntries.get("manifest.json");
      expect(manifestRaw).toBeDefined();
      const manifest = JSON.parse(manifestRaw!) as ExportManifestDto & {
        wealth?: {
          version: string;
          enabledModules: string[];
          uiPreferences: { locale: string; theme: string };
          nonRedistributableSeries: Array<{
            instrumentKey: string;
            source: string;
            redistributable: boolean;
            sampleCount: number;
          }>;
          recoveryInstructions: { docPath: string; csvImportEndpoint: string };
        };
      };
      expect(manifest.wealth).toBeDefined();
      expect(manifest.wealth!.version).toBe("wealth.v1");
      expect(manifest.wealth!.enabledModules).toContain("investments_net_worth");
      expect(manifest.wealth!.uiPreferences.locale).toBe("pl");
      expect(manifest.wealth!.uiPreferences.theme).toBe("nordic");
      expect(manifest.wealth!.recoveryInstructions.docPath).toBe(
        "docs/self-hosting.md",
      );
      expect(manifest.wealth!.recoveryInstructions.csvImportEndpoint).toBe(
        "/api/v1/quotes/import-csv",
      );

      // Non-redistributable series MUST contain Alpha's commercial identifiers ONLY (never Beta's!)
      const nrKeys = manifest.wealth!.nonRedistributableSeries.map(
        (s) => `${s.source}:${s.instrumentKey}`,
      );
      expect(nrKeys).toContain("twelve_data:equity:XWAR:ETFPL");
      expect(nrKeys).toContain("twelvedata:equity:XNAS:US500");
      expect(nrKeys).toContain("coingecko:crypto:ethereum");
      expect(nrKeys).toContain("metalpriceapi:metal:XAU");
      expect(nrKeys).not.toContain("twelvedata:equity:XETR:BETAONLY");
      expect(
        manifest.wealth!.nonRedistributableSeries.every(
          (s) => s.redistributable === false && s.sampleCount >= 1,
        ),
      ).toBe(true);

      // 8. Replay daily net worth (2023-2026) deterministically from the exported ZIP archive!
      const replayed = replayWealthDaysFromExport(ownerEntries, {
        from: roundtripFixture.range.from as Day,
        to: roundtripFixture.range.to as Day,
        baseCurrency: "PLN",
        view: "all",
      });
      const elapsedMs = performance.now() - perfStart;

      expect(replayed.days).toEqual(originalDays);
      expect(controlPlaneCalls).toBe(0);
      expect(elapsedMs).toBeLessThan(20_000);
    },
    90_000,
  );

  it(
    "validates M1/M2 (001->019) to M3 (020->028) forward upgrade without data loss, Vault KEK v1->v2 rotation (rewrap), and clean server restart with zero provider secrets",
    async () => {
      const upgradeConn = await db.createFreshDatabase();
      const repoMigrationsDir = path.resolve(
        import.meta.dirname,
        "../../packages/db/migrations",
      );
      const tmpM1M2Dir = fs.mkdtempSync(
        path.join(os.tmpdir(), "tresorium-m1m2-"),
      );

      let upAdminPool: TestPgPool | undefined;
      let upAppPool: TestPgPool | undefined;
      let upWorkerPool: TestPgPool | undefined;
      let upBootstrapPool: TestPgPool | undefined;
      let upAuthPool: TestPgPool | undefined;
      let upAuditPool: TestPgPool | undefined;
      let restartedApp: Awaited<ReturnType<typeof buildServer>> | undefined;

      try {
        for (const file of fs.readdirSync(repoMigrationsDir).sort()) {
          const match = /^(\d+)_/.exec(file);
          if (match && Number(match[1]) <= 19) {
            fs.copyFileSync(
              path.join(repoMigrationsDir, file),
              path.join(tmpM1M2Dir, file),
            );
          }
        }

        // Apply only M1/M2 migrations (001 -> 019)
        const m1m2Res = await migrate({
          connectionString: upgradeConn,
          migrationsDir: tmpM1M2Dir,
        });
        expect(m1m2Res.appliedVersions).toEqual(
          Array.from({ length: 19 }, (_, idx) => idx + 1),
        );

        upAdminPool = db.createPool(upgradeConn);
        upAppPool = db.createPool(
          await db.createRestrictedLoginUrl(["tresorium_app"], upgradeConn),
        );
        upWorkerPool = db.createPool(
          await db.createRestrictedLoginUrl(["tresorium_worker"], upgradeConn),
        );
        upBootstrapPool = db.createPool(
          await db.createRestrictedLoginUrl(
            ["tresorium_bootstrap"],
            upgradeConn,
          ),
        );
        upAuthPool = db.createPool(
          await db.createRestrictedLoginUrl(["tresorium_auth"], upgradeConn),
        );
        upAuditPool = db.createPool(
          await db.createRestrictedLoginUrl(["tresorium_audit"], upgradeConn),
        );

        // Seed M1/M2 user, workspace, checking account, and Vault envelope sealed under KEK v1
        const m2UserId = crypto.randomUUID();
        await upAuthPool.query(
          `INSERT INTO auth."user" (id, name, email, "emailVerified")
           VALUES ($1::uuid, 'Upgrade User', 'm1m2-upgrade@tresorium.test', true)`,
          [m2UserId],
        );
        const m2Ctx = await provision(m2UserId, {
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
          country: "PL",
          db: upBootstrapPool,
        });
        const m2ScopeRes = await upAdminPool.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid AND visibility = 'private'
           LIMIT 1`,
          [m2Ctx.workspace_id],
        );
        const m2Scope = {
          workspace_id: m2ScopeRes.rows[0]!.workspace_id,
          scope_id: m2ScopeRes.rows[0]!.id,
          owner_user_id: m2ScopeRes.rows[0]!.owner_user_id,
          visibility: m2ScopeRes.rows[0]!.visibility,
        };

        const kek1 = crypto.randomBytes(32);
        const kek2 = crypto.randomBytes(32);
        const m2AuthKey = crypto.randomBytes(32);
        const keyringV1 = createKeyring({
          activeVersion: 1,
          keys: { 1: kek1 },
          authKey: m2AuthKey,
        });

        const canaryBytes = Buffer.from(
          roundtripFixture.workspaceAlpha.vaultCanary.plaintext,
          "utf8",
        );
        const canaryRecordId =
          roundtripFixture.workspaceAlpha.vaultCanary.recordId;

        const m2Envelope = await withScope(
          m2Ctx,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Pre-Upgrade Checking', 'checking', 'PLN', 420000, '2024-01-01')`,
              [m2Scope.workspace_id, m2Scope.scope_id, m2Scope.owner_user_id],
            );
            return await sealVaultEnvelope(
              tx,
              m2Scope,
              canaryRecordId,
              canaryBytes,
              { keyring: keyringV1 },
            );
          },
          { pool: upAppPool },
        );

        // Apply remaining M3+ migrations (020 -> latest) on existing M1/M2 data!
        const m3UpgradeRes = await migrate({ connectionString: upgradeConn });
        expect(m3UpgradeRes.appliedVersions.length).toBeGreaterThanOrEqual(28);
        expect(m3UpgradeRes.appliedVersions.slice(0, 28)).toEqual(
          Array.from({ length: 28 }, (_, idx) => idx + 1),
        );
        await syncIssueTermsCatalog(upWorkerPool);

        // Rotate Vault KEK v1 -> v2 via rewrap()
        const keyringRotate = createKeyring({
          activeVersion: 2,
          keys: { 1: kek1, 2: kek2 },
          authKey: m2AuthKey,
        });
        const rewrappedCount = await rewrap(2, {
          db: upAdminPool,
          keyring: keyringRotate,
        });
        expect(rewrappedCount).toBeGreaterThanOrEqual(1);

        const kvCheck = await upAdminPool.query<{ kek_version: number }>(
          `SELECT kek_version FROM public.key_versions WHERE id = $1::uuid`,
          [m2Envelope.keyId],
        );
        expect(kvCheck.rows[0]?.kek_version).toBe(2);

        // Clean server restart using ONLY v2 KEK (v1 retired!) and ZERO provider API secrets
        const keyringV2Only = createKeyring({
          activeVersion: 2,
          keys: { 2: kek2 },
          authKey: m2AuthKey,
        });
        restartedApp = await buildServer({
          logger: false,
          staticDir: false,
          pool: upAppPool,
          workerPool: upWorkerPool,
          verifyMigrations: true,
          rateLimit: false,
          keyring: keyringV2Only,
          authOptions: {
            baseURL: origin,
            trustedOrigins: [origin],
            rpID: "localhost",
            rpName: "Tresorium",
            authPool: upAuthPool,
            bootstrapDb: upBootstrapPool,
            auditDb: upAuditPool,
            keyring: keyringV2Only,
            freshAgeSeconds: 300,
            rateLimitEnabled: false,
          },
        });
        await restartedApp.ready();

        const health = await restartedApp.inject({
          method: "GET",
          url: "/health/ready",
        });
        expect(health.statusCode).toBe(200);

        // Open pre-upgrade sealed envelope with KEK v2-only keyring & backfill M1/M2 account into M3 wealth_days!
        await withScope(
          m2Ctx,
          async (tx) => {
            const decrypted = await openVaultEnvelope(
              tx,
              m2Scope,
              canaryRecordId,
              m2Envelope,
              { keyring: keyringV2Only },
            );
            expect(Buffer.from(decrypted).toString("utf8")).toBe(
              roundtripFixture.workspaceAlpha.vaultCanary.plaintext,
            );
            await tx.client.query(
              `UPDATE public.workspaces
               SET enabled_modules = '["investments_net_worth"]'::jsonb
               WHERE id = $1::uuid`,
              [m2Ctx.workspace_id],
            );
          },
          { pool: upAppPool },
        );

        const upRunId = await backfill(
          m2Ctx,
          m2Scope,
          "2024-02-28",
          "2024-03-01",
          {
            pool: upAppPool,
            workerPool: upWorkerPool,
          },
        );
        await publish(upRunId, { ctx: m2Ctx, pool: upAppPool });

        const upgradedDays = await withScope(
          m2Ctx,
          async (tx) => {
            const res = await tx.client.query<{
              day: string;
              total_minor: string;
            }>(
              `SELECT wd.day::text AS day, wd.total_minor::text AS total_minor
               FROM public.wealth_days wd
               JOIN public.valuation_runs vr
                 ON vr.id = wd.run_id
               WHERE vr.is_active = true
               ORDER BY wd.day ASC`,
            );
            return res.rows;
          },
          { pool: upAppPool },
        );
        expect(upgradedDays.find((r) => r.day === "2024-02-29")?.total_minor).toBe(
          "420000",
        );
      } finally {
        await restartedApp?.close().catch(() => undefined);
        fs.rmSync(tmpM1M2Dir, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
