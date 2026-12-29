import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDataHealth } from "../../apps/api/src/dataHealth.js";
import { exportAll } from "../../apps/api/src/export.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  DataHealthResponseSchema,
  ImportCommitResponseSchema,
  ImportPreviewResponseSchema,
} from "../../packages/contracts/src/http.js";
import {
  type CalculationReport,
  type Ctx,
  evaluateStatementCoverage,
  evaluateTradeCostBasisGaps,
  expectedTradingSessionDay,
  type HealthIssue,
  isAllowedFixPath,
  issuesFromReconcileResult,
  issuesFromWealthGaps,
  MODULE_CATALOG,
  parseStatementClosingMinor,
  type Period,
  RELEASED_MODULES,
  type ReconcileResult,
  resolveNextAppliedDateRange,
  type Scope,
  setEnabledModules,
  type WealthGap,
} from "../../packages/core/src/index.js";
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

function toBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

async function collectAsyncIterable(
  iterable: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

const CUSTOM_CSV_MAPPING = {
  delimiter: ";" as const,
  headerRowIndex: 0,
  firstDataRowIndex: 1,
  columns: {
    booked: 0,
    payee: 1,
    title: 2,
    amount: 3,
    currency: 4,
    sourceId: 5,
  },
  amountMode: "signed" as const,
  decimalSeparator: "." as const,
  dateFormat: "YYYY-MM-DD" as const,
  defaultCurrency: "PLN",
};

function makeCsv(
  rows: ReadonlyArray<readonly [string, string, string, string, string, string]>,
): string {
  return [
    "Booked;Payee;Title;Amount;Currency;SourceId",
    ...rows.map((r) => r.join(";")),
  ].join("\n");
}

describe("M3v2-10 · Pure data_health domain logic (coverage, gaps, trading session, fix paths)", () => {
  it("releases data_health opt-in (defaultEnabled=false, in RELEASED_MODULES)", () => {
    expect(RELEASED_MODULES.has("data_health")).toBe(true);
    expect(MODULE_CATALOG.data_health.defaultEnabled).toBe(false);
    expect(MODULE_CATALOG.data_health.requires).toEqual([]);
  });

  it("finds half-open gap {from:'2024-02-01',to:'2024-03-01'} between Jan & Mar 2024 confirmed statements", () => {
    const res = evaluateStatementCoverage([
      {
        batchId: crypto.randomUUID(),
        fromDay: "2024-01-01",
        toDay: "2024-01-31",
        confirmed: true,
        batchStatus: "committed",
        closingMinor: 100_00n,
      },
      {
        batchId: crypto.randomUUID(),
        fromDay: "2024-03-01",
        toDay: "2024-03-31",
        confirmed: true,
        batchStatus: "committed",
        closingMinor: 150_00n,
      },
    ]);

    expect(res.status).toBe("gapped");
    expect(res.coveredRanges).toEqual([
      { from: "2024-01-01", to: "2024-02-01" },
      { from: "2024-03-01", to: "2024-04-01" },
    ]);
    expect(res.gaps).toHaveLength(1);
    expect(res.gaps[0]).toEqual({ from: "2024-02-01", to: "2024-03-01" });
    expect(res.completeSince).toBe("2024-03-01");
    expect(res.coveredThrough).toBe("2024-04-01");
  });

  it("merges overlapping & adjacent committed ranges and invalidates rolled-back or unconfirmed entries", () => {
    const merged = evaluateStatementCoverage([
      {
        batchId: crypto.randomUUID(),
        fromDay: "2024-01-01",
        toDay: "2024-01-20",
        confirmed: true,
        batchStatus: "committed",
        closingMinor: null,
      },
      {
        batchId: crypto.randomUUID(),
        fromDay: "2024-01-15",
        toDay: "2024-02-15",
        confirmed: true,
        batchStatus: "committed",
        closingMinor: null,
      },
      {
        batchId: crypto.randomUUID(),
        fromDay: "2024-02-16",
        toDay: "2024-03-31",
        confirmed: true,
        batchStatus: "committed",
        closingMinor: null,
      },
    ]);
    expect(merged.status).toBe("complete");
    expect(merged.gaps).toEqual([]);
    expect(merged.coveredRanges).toEqual([
      { from: "2024-01-01", to: "2024-04-01" },
    ]);
    expect(merged.completeSince).toBe("2024-01-01");

    // Reversed & partially_reversed & unconfirmed batches are excluded from committed coverage
    const afterRollback = evaluateStatementCoverage([
      {
        batchId: crypto.randomUUID(),
        fromDay: "2024-01-01",
        toDay: "2024-01-31",
        confirmed: true,
        batchStatus: "committed",
        closingMinor: null,
      },
      {
        batchId: crypto.randomUUID(),
        fromDay: "2024-02-01",
        toDay: "2024-02-29",
        confirmed: true,
        batchStatus: "reversed",
        closingMinor: null,
      },
      {
        batchId: crypto.randomUUID(),
        fromDay: "2024-02-10",
        toDay: "2024-02-20",
        confirmed: true,
        batchStatus: "partially_reversed",
        closingMinor: null,
      },
      {
        batchId: crypto.randomUUID(),
        fromDay: "2024-02-01",
        toDay: "2024-02-29",
        confirmed: false,
        batchStatus: "committed",
        closingMinor: null,
      },
      {
        batchId: crypto.randomUUID(),
        fromDay: "2024-03-01",
        toDay: "2024-03-31",
        confirmed: true,
        batchStatus: "committed",
        closingMinor: null,
      },
    ]);
    expect(afterRollback.status).toBe("gapped");
    expect(afterRollback.gaps).toEqual([{ from: "2024-02-01", to: "2024-03-01" }]);

    // Without declared / confirmed coverage -> unknown (never fabricated gaps)
    const unknown = evaluateStatementCoverage([
      {
        batchId: crypto.randomUUID(),
        fromDay: "2024-01-01",
        toDay: "2024-01-31",
        confirmed: false,
        batchStatus: "committed",
        closingMinor: null,
      },
    ]);
    expect(unknown.status).toBe("unknown");
    expect(unknown.gaps).toEqual([]);
    expect(unknown.completeSince).toBeNull();
  });

  it("computes expected trading session day for exchange MICs vs 24/7 CRYPTO", () => {
    // 2024-03-17 is Sunday; 2024-03-15 is Friday
    expect(expectedTradingSessionDay("2024-03-17", "XWAR")).toBe("2024-03-15");
    expect(expectedTradingSessionDay("2024-03-16", "XNAS")).toBe("2024-03-15");
    expect(expectedTradingSessionDay("2024-03-18", "XWAR")).toBe("2024-03-18");
    expect(expectedTradingSessionDay("2024-03-17", "CRYPTO")).toBe("2024-03-17");
    // Holiday closed day on Friday -> rolls back to Thursday
    expect(
      expectedTradingSessionDay("2024-03-17", "XWAR", new Set(["2024-03-15"])),
    ).toBe("2024-03-14");
  });

  it("maps ReconcileResult and WealthGap into HealthIssue[] with valid fixPath and zero raw text", () => {
    const accountId = crypto.randomUUID();
    const batchId = crypto.randomUUID();
    const pairId = crypto.randomUUID();
    const period: Period = { from: "2024-01-01", to: "2024-04-01" };

    const rec: ReconcileResult = {
      accountId,
      batchId,
      decisions: [
        {
          rowIndex: 0,
          fingerprint: "a".repeat(64),
          sourceId: "src-1",
          decision: "conflict",
          transactionId: null,
          reason: "SOURCE_ID_PAYLOAD_CONFLICT",
          conflictCandidateIds: [],
        },
      ],
      postedIds: [],
      duplicateIds: [],
      conflicts: [
        {
          rowIndex: 0,
          fingerprint: "a".repeat(64),
          sourceId: "src-1",
          decision: "conflict",
          transactionId: null,
          reason: "SOURCE_ID_PAYLOAD_CONFLICT",
          conflictCandidateIds: [],
        },
      ],
      transferPairs: [
        {
          id: pairId,
          workspaceId: crypto.randomUUID(),
          scopeId: crypto.randomUUID(),
          ownerUserId: crypto.randomUUID(),
          visibility: "shared",
          leftTransactionId: crypto.randomUUID(),
          rightTransactionId: crypto.randomUUID(),
          status: "proposed",
          feeMinor: null,
          createdAt: "2024-02-10T10:00:00.000Z",
          revision: 1n,
        },
      ],
      effects: [],
    };
    const recIssues = issuesFromReconcileResult(rec, period);
    expect(recIssues.map((i) => i.code)).toContain("IMPORT_CONFLICT");
    expect(recIssues.map((i) => i.code)).toContain("TRANSFER_PROPOSAL_PENDING");
    for (const issue of recIssues) {
      expect(isAllowedFixPath(issue.fixPath, ["data_health"])).toBe(true);
    }

    const gap: WealthGap = {
      kind: "broker_quote",
      day: "2024-02-15",
      instrument: "equity:XWAR:PKN",
      currency: "PLN",
      reason: "NO_QUOTE_IN_WINDOW",
      lastKnownDay: "2024-02-10",
    };
    const wealthIssues = issuesFromWealthGaps([gap], period, {
      resourceId: crypto.randomUUID(),
      investmentsEnabled: true,
    });
    expect(wealthIssues).toHaveLength(1);
    expect(wealthIssues[0]!.code).toBe("VALUATION_GAP");
    expect(
      isAllowedFixPath(wealthIssues[0]!.fixPath, [
        "data_health",
        "investments_net_worth",
      ]),
    ).toBe(true);

    // FixPath validator rejects external URLs and disabled module routes
    expect(isAllowedFixPath("https://evil.test/phish", ["data_health"])).toBe(
      false,
    );
    expect(isAllowedFixPath("//evil.test/x", ["data_health"])).toBe(false);
    expect(isAllowedFixPath("/investments", ["data_health"])).toBe(false);
    expect(isAllowedFixPath("/receipts/123", ["data_health"])).toBe(false);
    expect(isAllowedFixPath("/onboarding?module=investments_net_worth", ["data_health"])).toBe(
      true,
    );
  });

  it("parses Polish comma & spaced decimals alongside dot decimals for statement closing balances", () => {
    expect(parseStatementClosingMinor("1250,00", "PLN")).toBe(125000n);
    expect(parseStatementClosingMinor("1 250,50", "PLN")).toBe(125050n);
    expect(parseStatementClosingMinor("1\u00A0250,50", "PLN")).toBe(125050n);
    expect(parseStatementClosingMinor("1250.00", "PLN")).toBe(125000n);
    expect(parseStatementClosingMinor("-42,15", "PLN")).toBe(-4215n);
    expect(parseStatementClosingMinor("   ", "PLN")).toBeNull();
    expect(() => parseStatementClosingMinor("1,2,3", "PLN")).toThrow();
    expect(() => parseStatementClosingMinor("not-a-number", "PLN")).toThrow();
  });

  it("adjusts trade cost-basis timelines accurately across forward and reverse stock splits", () => {
    const scopeId = crypto.randomUUID();
    const portfolioId = crypto.randomUUID();
    const fwdInst = crypto.randomUUID();
    const revInst = crypto.randomUUID();
    const revSellId = crypto.randomUUID();
    const period: Period = { from: "2024-01-01", to: "2024-06-01" };

    const gaps = evaluateTradeCostBasisGaps(
      [
        // Forward 4:1 split: buy 1 -> 4:1 split -> sell 4 (fully covered, ZERO gap)
        {
          tradeId: crypto.randomUUID(),
          scopeId,
          portfolioId,
          instrumentId: fwdInst,
          symbol: "FWD",
          kind: "buy",
          taxDay: "2024-01-10",
          qtyAtoms: 10000n,
          qtyScale: 4,
          grossMinor: 40000n,
          splitN: null,
          splitD: null,
        },
        {
          tradeId: crypto.randomUUID(),
          scopeId,
          portfolioId,
          instrumentId: fwdInst,
          symbol: "FWD",
          kind: "split",
          taxDay: "2024-02-01",
          qtyAtoms: null,
          qtyScale: null,
          grossMinor: null,
          splitN: 4n,
          splitD: 1n,
        },
        {
          tradeId: crypto.randomUUID(),
          scopeId,
          portfolioId,
          instrumentId: fwdInst,
          symbol: "FWD",
          kind: "sell",
          taxDay: "2024-03-01",
          qtyAtoms: 40000n,
          qtyScale: 4,
          grossMinor: 44000n,
          splitN: null,
          splitD: null,
        },
        // Reverse 1:10 split oversell: buy 10 -> 1:10 split (=1 share) -> sell 5 (UNCOVERED_SELL!)
        {
          tradeId: crypto.randomUUID(),
          scopeId,
          portfolioId,
          instrumentId: revInst,
          symbol: "REV",
          kind: "buy",
          taxDay: "2024-01-10",
          qtyAtoms: 100000n,
          qtyScale: 4,
          grossMinor: 50000n,
          splitN: null,
          splitD: null,
        },
        {
          tradeId: crypto.randomUUID(),
          scopeId,
          portfolioId,
          instrumentId: revInst,
          symbol: "REV",
          kind: "split",
          taxDay: "2024-02-01",
          qtyAtoms: null,
          qtyScale: null,
          grossMinor: null,
          splitN: 1n,
          splitD: 10n,
        },
        {
          tradeId: revSellId,
          scopeId,
          portfolioId,
          instrumentId: revInst,
          symbol: "REV",
          kind: "sell",
          taxDay: "2024-03-01",
          qtyAtoms: 50000n,
          qtyScale: 4,
          grossMinor: 25000n,
          splitN: null,
          splitD: null,
        },
      ],
      period,
    );

    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toEqual({
      tradeId: revSellId,
      portfolioId,
      taxDay: "2024-03-01",
      symbol: "REV",
      reason: "UNCOVERED_SELL",
    });
  });

  it("guards DataHealth date range updates so invalid ranges never trigger auto-refetch", () => {
    const initial = { from: "", to: "" };
    // Invalid draft where from >= to returns identical reference
    expect(resolveNextAppliedDateRange("2025-06-01", "2025-05-01", initial)).toBe(
      initial,
    );
    expect(resolveNextAppliedDateRange("2025-06-01", "2025-06-01", initial)).toBe(
      initial,
    );
    // Partial draft date returns identical reference
    expect(resolveNextAppliedDateRange("2025-06-01", "", initial)).toBe(initial);
    // Valid draft updates applied range
    const applied = resolveNextAppliedDateRange("2025-01-01", "2025-06-01", initial);
    expect(applied).toEqual({ from: "2025-01-01", to: "2025-06-01" });
    // Re-applying identical valid range preserves reference identity
    expect(resolveNextAppliedDateRange("2025-01-01", "2025-06-01", applied)).toBe(
      applied,
    );
  });
});

describe("M3v2-10 · Integration: statement coverage, data-health API, RLS isolation, disabled sources & archive round-trip", () => {
  const baseUrl = "http://localhost:3110";
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let keyring: ReturnType<typeof createKeyring>;
  let app: Awaited<ReturnType<typeof buildServer>>;

  interface AuthedUser {
    readonly userId: string;
    readonly workspaceId: string;
    readonly jar: Map<string, string>;
    readonly csrfToken: string;
    readonly ctx: Ctx;
  }

  async function signUpUser(name: string): Promise<AuthedUser> {
    const email = `${name.toLowerCase().replace(/[^a-z0-9]/g, "")}-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: baseUrl, "content-type": "application/json" },
      payload: { email, password: "Str0ng!Password123", name },
    });
    expect(res.statusCode).toBe(200);
    const jar = extractSetCookies(res.headers["set-cookie"]);
    const userId = (res.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;

    const wsRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
      [userId],
    );
    const workspaceId = wsRes.rows[0]!.id;

    return {
      userId,
      workspaceId,
      jar,
      csrfToken,
      ctx: { workspace_id: workspaceId, user_id: userId, role: "owner" },
    };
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

  async function createAccountHttp(
    user: AuthedUser,
    opts: {
      name: string;
      currency?: string;
      openingBalanceMinor?: string;
      openingBalanceOn?: string;
      openingState?: "known" | "unknown";
      visibility?: "shared" | "private";
      workspaceIdOverride?: string;
    },
  ): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": `acc-${crypto.randomUUID()}`,
        "content-type": "application/json",
        ...(opts.workspaceIdOverride
          ? { "x-workspace-id": opts.workspaceIdOverride }
          : {}),
      },
      payload: {
        name: opts.name,
        kind: "checking",
        currency: opts.currency ?? "PLN",
        visibility: opts.visibility ?? "shared",
        openingBalanceOn: opts.openingBalanceOn ?? "2024-01-01",
        ...(opts.openingState === "unknown"
          ? { openingState: "unknown" }
          : {
              openingState: "known",
              openingBalanceMinor: opts.openingBalanceMinor ?? "0",
            }),
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { account: { id: string } }).account.id;
  }

  async function previewAndCommitCsv(
    user: AuthedUser,
    opts: {
      accountId: string;
      rows: ReadonlyArray<
        readonly [string, string, string, string, string, string]
      >;
      statementPeriod?: {
        readonly fromDay: string;
        readonly toDay: string;
        readonly closingMinor?: string | null;
        readonly confirmed?: boolean;
      };
      workspaceIdOverride?: string;
    },
  ) {
    const csv = makeCsv(opts.rows);
    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": `prev-${crypto.randomUUID()}`,
        "content-type": "application/json",
        ...(opts.workspaceIdOverride
          ? { "x-workspace-id": opts.workspaceIdOverride }
          : {}),
      },
      payload: {
        accountId: opts.accountId,
        fileBase64: toBase64(csv),
        format: "csv",
        mapping: CUSTOM_CSV_MAPPING,
        ...(opts.statementPeriod
          ? { statementPeriod: opts.statementPeriod }
          : {}),
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = ImportPreviewResponseSchema.parse(previewRes.json());
    if (preview.status !== "ready") {
      throw new Error("Expected ready preview");
    }

    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${preview.batch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": `com-${crypto.randomUUID()}`,
        "content-type": "application/json",
        ...(opts.workspaceIdOverride
          ? { "x-workspace-id": opts.workspaceIdOverride }
          : {}),
      },
      payload: {
        revision: preview.batch.revision,
        inputHash: preview.batch.inputHash,
        ...(preview.opening.requiresAcceptance
          ? {
              expectedAccountRevision: preview.opening.accountRevision,
              expectedOpening: preview.opening.proposed,
              acceptOpeningChange: true,
            }
          : {}),
        ...(opts.statementPeriod
          ? { statementPeriod: opts.statementPeriod }
          : {}),
      },
    });
    expect(commitRes.statusCode).toBe(200);
    return ImportCommitResponseSchema.parse(commitRes.json());
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );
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
      keyring,
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("returns 403 MODULE_DISABLED when data_health is off, supports opt-in enable, detects Jan/Mar 2024 gap, merges overlapping ranges, invalidates coverage on rollback, and reports unknown without declared period", async () => {
    const owner = await signUpUser("gaps-owner");

    // 1. Module off by default -> 403 MODULE_DISABLED
    const disabledRes = await app.inject({
      method: "GET",
      url: "/api/v1/data-health?from=2024-01-01&to=2024-04-01",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(disabledRes.statusCode).toBe(403);
    expect((disabledRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    // 2. Opt-in enable data_health via PUT /api/v1/modules
    const enableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `mod-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: ["data_health"] },
    });
    expect(enableRes.statusCode).toBe(200);

    // 3. Create account A (opening 1000.00 PLN on 2024-01-01) and import Jan & Mar 2024 confirmed statements
    const accA = await createAccountHttp(owner, {
      name: "Main Checking",
      openingBalanceMinor: "100000",
      openingBalanceOn: "2024-01-01",
    });

    const janCommit = await previewAndCommitCsv(owner, {
      accountId: accA,
      rows: [
        ["2024-01-10", "Groceries", "Shop Jan", "-200.00", "PLN", "jan-1"],
      ],
      statementPeriod: {
        fromDay: "2024-01-01",
        toDay: "2024-01-31",
        closingMinor: "80000",
        confirmed: true,
      },
    });
    expect(janCommit.statementCoverage?.confirmed).toBe(true);
    expect(janCommit.statementCoverage?.fromDay).toBe("2024-01-01");
    expect(janCommit.statementCoverage?.toDay).toBe("2024-01-31");

    await previewAndCommitCsv(owner, {
      accountId: accA,
      rows: [
        ["2024-03-10", "Salary", "March Pay", "500.00", "PLN", "mar-1"],
      ],
      statementPeriod: {
        fromDay: "2024-03-01",
        toDay: "2024-03-31",
        closingMinor: "130000",
        confirmed: true,
      },
    });

    // 4. GET /api/v1/data-health -> exact gap { from: '2024-02-01', to: '2024-03-01' }
    const healthRes1 = await app.inject({
      method: "GET",
      url: "/api/v1/data-health?view=all&from=2024-01-01&to=2024-04-01",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(healthRes1.statusCode).toBe(200);
    const body1 = DataHealthResponseSchema.parse(healthRes1.json());
    const gap = body1.value.find(
      (i) => i.code === "STATEMENT_GAP" && i.resourceId === accA,
    );
    expect(gap).toBeDefined();
    expect(gap!.period).toEqual({ from: "2024-02-01", to: "2024-03-01" });
    expect(gap!.reports.length).toBeGreaterThan(0);
    expect(isAllowedFixPath(gap!.fixPath, ["data_health"])).toBe(true);
    expect(body1.statementCompleteSince).toBe("2024-03-01");
    expect(body1.complete).toBe(false);
    // Zero numeric score anywhere in payload
    expect("score" in body1).toBe(false);

    // Also verify direct getDataHealth(tx, view, period) signature
    const directReport: CalculationReport<HealthIssue[]> = await withScope(
      owner.ctx,
      (tx) =>
        getDataHealth(tx, "all", { from: "2024-01-01", to: "2024-04-01" }),
      { pool: appPool },
    );
    const directGap = directReport.value?.find(
      (i) => i.code === "STATEMENT_GAP" && i.resourceId === accA,
    );
    expect(directGap?.period).toEqual({ from: "2024-02-01", to: "2024-03-01" });

    // 5. Import overlapping Feb statement (2024-01-25..2024-03-05) -> merges & closes gap
    const febCommit = await previewAndCommitCsv(owner, {
      accountId: accA,
      rows: [
        ["2024-02-14", "Cafe", "Coffee Feb", "-50.00", "PLN", "feb-1"],
      ],
      statementPeriod: {
        fromDay: "2024-01-25",
        toDay: "2024-03-05",
        closingMinor: "75000",
        confirmed: true,
      },
    });
    // Note: March closing balance is now 125000 vs 130000 declared, so gap is gone while EOD balance mismatch is detected!
    const healthRes2 = await app.inject({
      method: "GET",
      url: "/api/v1/data-health?view=all&from=2024-01-01&to=2024-04-01",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(healthRes2.statusCode).toBe(200);
    const body2 = DataHealthResponseSchema.parse(healthRes2.json());
    expect(
      body2.value.filter(
        (i) => i.code === "STATEMENT_GAP" && i.resourceId === accA,
      ),
    ).toEqual([]);
    expect(body2.statementCompleteSince).toBe("2024-01-01");
    // Unreconciled EOD closing balance mismatch on March statement (130000 declared vs 125000 live)
    const balanceMismatch = body2.value.find(
      (i) => i.code === "BALANCE_UNRECONCILED" && i.resourceId === accA,
    );
    expect(balanceMismatch).toBeDefined();
    expect(isAllowedFixPath(balanceMismatch!.fixPath, ["data_health"])).toBe(
      true,
    );

    // 6. Roll back Feb batch -> coverage invalidated, gap reappears!
    const planRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${febCommit.batch.id}/rollback`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(planRes.statusCode).toBe(200);
    const plan = planRes.json() as { digest: string };
    const execRollbackRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${febCommit.batch.id}/rollback`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `rb-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { mode: "full", digest: plan.digest },
    });
    expect(execRollbackRes.statusCode).toBe(200);

    const healthRes3 = await app.inject({
      method: "GET",
      url: "/api/v1/data-health?view=all&from=2024-01-01&to=2024-04-01",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(healthRes3.statusCode).toBe(200);
    const body3 = DataHealthResponseSchema.parse(healthRes3.json());
    const restoredGap = body3.value.find(
      (i) => i.code === "STATEMENT_GAP" && i.resourceId === accA,
    );
    expect(restoredGap?.period).toEqual({
      from: "2024-02-01",
      to: "2024-03-01",
    });

    // 7. Account B with spending silence (Jan 5 & Mar 5 transactions) and NO declared period -> unknown, ZERO STATEMENT_GAP
    const accB = await createAccountHttp(owner, {
      name: "Silent Spending Account",
      openingBalanceMinor: "50000",
      openingBalanceOn: "2024-01-01",
    });
    const silentCommit = await previewAndCommitCsv(owner, {
      accountId: accB,
      rows: [
        ["2024-01-05", "Bakery", "Roll", "-10.00", "PLN", "sil-1"],
        ["2024-03-05", "Bakery", "Bread", "-15.00", "PLN", "sil-2"],
      ],
    });
    expect(silentCommit.statementCoverage).toBeNull();

    const healthRes4 = await app.inject({
      method: "GET",
      url: `/api/v1/data-health?view=all&from=2024-01-01&to=2024-04-01&accountId=${accB}`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(healthRes4.statusCode).toBe(200);
    const body4 = DataHealthResponseSchema.parse(healthRes4.json());
    expect(
      body4.value.filter(
        (i) => i.code === "STATEMENT_GAP" && i.resourceId === accB,
      ),
    ).toEqual([]);
    expect(
      body4.value.some(
        (i) => i.code === "STATEMENT_COVERAGE_UNKNOWN" && i.resourceId === accB,
      ),
    ).toBe(true);
    expect(
      body4.accountCoverage.find((c) => c.accountId === accB)?.status,
    ).toBe("unknown");
  }, 60_000);

  it("collects all issue classes with zero raw text leakage, masks disabled source modules to settings, and enforces RLS isolation against partner private data", async () => {
    const owner = await signUpUser("diag-owner");
    const partner = await signUpUser("diag-partner");

    // Create household workspace & add partner with private scope
    const hhRes = await bootstrapPool.query<{ workspace_id: string }>(
      `SELECT workspace_id
       FROM app_bootstrap.create_household_workspace($1::uuid, 'Diag Household', 'PLN', 'Europe/Warsaw', 'PL')`,
      [owner.userId],
    );
    const wsId = hhRes.rows[0]!.workspace_id;
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
       VALUES ($1::uuid, $2::uuid, 'member', 'active', 1)`,
      [wsId, partner.userId],
    );
    await adminPool.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'private')`,
      [wsId, partner.userId],
    );

    const sharedScope = await loadScope(wsId, "shared");
    const partnerPrivScope = await loadScope(wsId, "private", partner.userId);
    const ownerHhCtx: Ctx = {
      workspace_id: wsId,
      user_id: owner.userId,
      role: "owner",
    };
    const partnerCtx: Ctx = {
      workspace_id: wsId,
      user_id: partner.userId,
      role: "member",
    };

    // Enable data_health + receipts_invoices + investments_net_worth
    await withScope(
      ownerHhCtx,
      (tx) =>
        setEnabledModules(tx, [
          "data_health",
          "receipts_invoices",
          "investments_net_worth",
        ]),
      { pool: appPool },
    );

    const SECRET_PAYEE = "SECRET_BANK_PAYEE_CANARY_991";
    const SECRET_TITLE = "SECRET_BANK_TITLE_CANARY_992";
    const SECRET_DOC_VENDOR = "SECRET_DOC_VENDOR_CANARY_993";
    const SECRET_DOC_FILE = "secret-invoice-canary-994.webp";

    // A. Account with opening_state = 'unknown'
    const unknownOpenAcc = await createAccountHttp(owner, {
      name: "Unknown Opening Acc",
      openingState: "unknown",
      openingBalanceOn: "2024-01-01",
      workspaceIdOverride: wsId,
    });

    // B. Import conflict + partially_reversed batch + external booking confirmation + proposed/broken transfer pair
    const mainAcc = await createAccountHttp(owner, {
      name: "Primary Shared",
      openingBalanceMinor: "100000",
      openingBalanceOn: "2024-01-01",
      workspaceIdOverride: wsId,
    });
    const secondAcc = await createAccountHttp(owner, {
      name: "Secondary Shared",
      openingBalanceMinor: "50000",
      openingBalanceOn: "2024-01-01",
      workspaceIdOverride: wsId,
    });

    const seededIds = await withScope(
      ownerHhCtx,
      async (tx) => {
        // 1. Committed tx + conflicted preview import_row containing canary bank text
        const tx1Res = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source, source_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2024-02-10', -10000, 'PLN', $5::text, $6::text, 'import', 'ext-conflict-1')
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            mainAcc,
            SECRET_PAYEE,
            SECRET_TITLE,
          ],
        );
        const tx1Id = tx1Res.rows[0]!.id;

        const tx2Res = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2024-02-10', 9500, 'PLN', $5::text, $6::text, 'manual')
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            secondAcc,
            SECRET_PAYEE,
            SECRET_TITLE,
          ],
        );
        const tx2Id = tx2Res.rows[0]!.id;

        // Inconsistent transfer pair (same currency, unequal amounts, no fee) + proposed status
        const pairRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transfer_pairs (
             workspace_id, scope_id, owner_user_id, visibility,
             left_transaction_id, right_transaction_id, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'proposed')
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            tx1Id,
            tx2Id,
          ],
        );
        const pairId = pairRes.rows[0]!.id;

        // Partially reversed batch with conflict row
        const batchRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, format, input_hash, status, row_count, expires_at, committed_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'csv', $5::text, 'partially_reversed', 1, now() + interval '1 hour', now())
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            mainAcc,
            "b".repeat(64),
          ],
        );
        const partialBatchId = batchRes.rows[0]!.id;

        await tx.client.query(
          `INSERT INTO public.import_rows (
             workspace_id, scope_id, owner_user_id, visibility,
             batch_id, row_index, booked_on, amount_minor, currency, payee, title, source_id, fingerprint, decision, error_code
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 0, '2024-02-10', -10000, 'PLN', $5::text, $6::text, 'ext-conflict-1', $7::text, 'conflict', 'SOURCE_ID_PAYLOAD_CONFLICT')`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            partialBatchId,
            SECRET_PAYEE,
            SECRET_TITLE,
            "c".repeat(64),
          ],
        );

        // External PSD2 booking confirmation diverging from another confirmation source_ref on tx1
        await tx.client.query(
          `INSERT INTO public.booking_confirmations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, batch_id, source, source_ref
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'import:csv', 'ext-ref-A'),
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'enable_banking', 'ext-ref-B')`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            tx1Id,
            partialBatchId,
          ],
        );

        // 2. Incomplete document (ready, missing total_minor & unlinked, with canary vendor/filename)
        const docRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.documents (
             workspace_id, scope_id, owner_user_id, visibility,
             doc_type, original_filename, mime_type, plain_size_bytes,
             captured_on, vendor_name, uploaded_by_user_id, status,
             storage_backend, storage_key,
             cipher_size_bytes, plain_sha256, wrapped_file_key,
             wrap_nonce, wrap_tag, content_nonce, content_tag
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             'receipt', $4::text, 'image/webp', 128,
             '2024-02-12', $5::text, $6::uuid, 'ready',
             'disk', $7::text,
             144, $8::bytea, $9::bytea,
             $10::bytea, $11::bytea, $12::bytea, $13::bytea
           )
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            SECRET_DOC_FILE,
            SECRET_DOC_VENDOR,
            owner.userId,
            `docs/${crypto.randomUUID()}.enc`,
            crypto.randomBytes(32),
            crypto.randomBytes(32),
            crypto.randomBytes(12),
            crypto.randomBytes(16),
            crypto.randomBytes(12),
            crypto.randomBytes(16),
          ],
        );
        const doc = { id: docRes.rows[0]!.id };

        // 3. Investments: portfolio + instrument + buy & uncovered sell + fx_pending lot
        const instRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
           VALUES ('US0378331005', 'XNAS', 'AAPL', 'Apple Inc.', 'equity', 'USD', 4)
           RETURNING id`,
        );
        const instId = instRes.rows[0]!.id;

        const portRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, tax_wrapper, asset_class, currency
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Broker USD', 'taxable', 'equity', 'USD')
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
          ],
        );
        const portfolioId = portRes.rows[0]!.id;

        const buyRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
             qty_atoms, qty_scale, gross_minor, gross_currency, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'buy', '2024-02-01T12:00:00Z', 0, '2024-02-01', 10000, 4, 10000, 'USD', 'active')
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            portfolioId,
            instId,
          ],
        );
        const buyTradeId = buyRes.rows[0]!.id;

        // Uncovered sell (selling 2.0000 shares when only 1.0000 was bought -> cost basis gap!)
        const sellRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
             qty_atoms, qty_scale, gross_minor, gross_currency, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'sell', '2024-02-20T12:00:00Z', 0, '2024-02-20', 20000, 4, 22000, 'USD', 'active')
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            portfolioId,
            instId,
          ],
        );
        const sellTradeId = sellRes.rows[0]!.id;

        const lotRunRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.lot_runs (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, generation, is_current, reason, fx_pending_count, event_count, lot_count, match_count
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 1, true, 'initial', 1, 2, 1, 0)
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            portfolioId,
          ],
        );
        const lotRunId = lotRunRes.rows[0]!.id;

        const lotRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.lots (
             workspace_id, scope_id, owner_user_id, visibility,
             run_id, recalc_generation, is_current, portfolio_id, instrument_id, buy_trade_id,
             lot_index, acquired_at, acquired_sequence, tax_day,
             original_qty_atoms, basis_qty_atoms, remaining_qty_atoms, qty_scale,
             buy_gross_pln, buy_fee_pln, cost_basis_pln, basis_cost_pln, remaining_cost_basis_pln,
             fx_pending
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, 1, true, $5::uuid, $6::uuid, $7::uuid,
             0, '2024-02-01T12:00:00Z', 0, '2024-02-01',
             10000, 10000, 10000, 4,
             0, 0, 0, 0, 0,
             true
           )
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            lotRunId,
            portfolioId,
            instId,
            buyTradeId,
          ],
        );
        const lotId = lotRes.rows[0]!.id;

        // 4. Shared market_gaps + scoped byok_market_gaps + stale valuation_run
        const mktGapRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.market_gaps (
             source, gap_kind, license_tier, instrument, mic, currency, basis, interval,
             range_from, range_to, status
           )
           VALUES ('stooq', 'market', 'public', 'equity:XNAS:AAPL', 'XNAS', 'USD', 'raw', '1day', '2024-02-10', '2024-02-15', 'pending')
           RETURNING id`,
        );
        const marketGapId = mktGapRes.rows[0]!.id;

        const byokGapRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.byok_market_gaps (
             workspace_id, scope_id, owner_user_id, visibility,
             byok_key_fingerprint, source, license_tier, instrument, mic, currency, basis, interval,
             range_from, range_to, status
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::text, 'twelvedata', 'byok', 'equity:XNAS:AAPL', 'XNAS', 'USD', 'raw', '1day',
             '2024-02-16', '2024-02-20', 'entitlement_denied'
           )
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            "d".repeat(64),
          ],
        );
        const byokGapId = byokGapRes.rows[0]!.id;

        const valRunRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.valuation_runs (
             workspace_id, scope_id, owner_user_id, visibility,
             generation, state, base_currency, from_day, to_day, source_revision, membership_epoch,
             missing_count, missing_summary, is_active, published_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             1, 'published', 'PLN', '2024-01-01', '2024-03-10', 'rev-1', 1,
             0, '[]'::jsonb, true, now()
           )
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
          ],
        );
        const valRunId = valRunRes.rows[0]!.id;

        return {
          pairId,
          partialBatchId,
          docId: doc.id,
          lotId,
          sellTradeId,
          marketGapId,
          byokGapId,
          valRunId,
        };
      },
      { pool: appPool },
    );

    // Partner seeds a PRIVATE account with statement gap & private incomplete doc
    const partnerPrivIds = await withScope(
      partnerCtx,
      async (tx) => {
        const pAccRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Partner Secret Vault', 'checking', 'PLN', 'unknown', 0, '2024-01-01')
           RETURNING id`,
          [
            partnerPrivScope.workspace_id,
            partnerPrivScope.scope_id,
            partnerPrivScope.owner_user_id,
          ],
        );
        const pAccId = pAccRes.rows[0]!.id;

        const pDocRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.documents (
             workspace_id, scope_id, owner_user_id, visibility,
             doc_type, original_filename, mime_type, plain_size_bytes,
             captured_on, uploaded_by_user_id, status,
             storage_backend, storage_key
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'receipt', 'partner-private-canary.webp', 'image/webp', 128,
             '2024-02-15', $4::uuid, 'pending',
             'disk', $5::text
           )
           RETURNING id`,
          [
            partnerPrivScope.workspace_id,
            partnerPrivScope.scope_id,
            partnerPrivScope.owner_user_id,
            partner.userId,
            `docs/${crypto.randomUUID()}.enc`,
          ],
        );
        return { pAccId, pDocId: pDocRes.rows[0]!.id };
      },
      { pool: appPool },
    );

    // Query as OWNER (period up to Sunday 2024-03-18 half-open -> inclusive end 2024-03-17, expected session Friday 2024-03-15 -> run to_day 2024-03-10 is STALE!)
    const ownerRes = await app.inject({
      method: "GET",
      url: "/api/v1/data-health?view=all&from=2024-01-01&to=2024-03-18",
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": wsId,
      },
    });
    expect(ownerRes.statusCode).toBe(200);
    const ownerHealth = DataHealthResponseSchema.parse(ownerRes.json());
    const ownerRaw = JSON.stringify(ownerHealth);

    // Every single required issue class detected!
    const codes = new Set(ownerHealth.value.map((i) => i.code));
    expect(codes.has("OPENING_BALANCE_UNKNOWN")).toBe(true);
    expect(codes.has("IMPORT_PARTIAL_ROLLBACK")).toBe(true);
    expect(codes.has("IMPORT_CONFLICT")).toBe(true);
    expect(codes.has("IMPORT_CONFIRMATION_CONFLICT")).toBe(true);
    expect(codes.has("TRANSFER_PAIR_INCONSISTENT")).toBe(true);
    expect(codes.has("DOCUMENT_INCOMPLETE")).toBe(true);
    expect(codes.has("LOT_FX_PENDING")).toBe(true);
    expect(codes.has("COST_BASIS_GAP")).toBe(true);
    expect(codes.has("MARKET_GAP")).toBe(true);
    expect(codes.has("BYOK_MARKET_GAP")).toBe(true);
    expect(codes.has("VALUATION_STALE")).toBe(true);

    // Zero raw bank descriptions / document text leaked in diagnostic output!
    expect(ownerRaw).not.toContain(SECRET_PAYEE);
    expect(ownerRaw).not.toContain(SECRET_TITLE);
    expect(ownerRaw).not.toContain(SECRET_DOC_VENDOR);
    expect(ownerRaw).not.toContain(SECRET_DOC_FILE);

    // Owner NEVER sees partner's private account or private document!
    expect(ownerRaw).not.toContain(partnerPrivIds.pAccId);
    expect(ownerRaw).not.toContain(partnerPrivIds.pDocId);

    // Every fixPath opens an allowed route given enabled modules
    const allEnabled = [
      "data_health",
      "receipts_invoices",
      "investments_net_worth",
    ] as const;
    for (const issue of ownerHealth.value) {
      expect(isAllowedFixPath(issue.fixPath, allEnabled)).toBe(true);
    }
    expect(
      ownerHealth.value.find((i) => i.resourceId === seededIds.docId)?.fixPath,
    ).toBe(`/receipts/${seededIds.docId}`);
    expect(
      ownerHealth.value.find((i) => i.resourceId === unknownOpenAcc)?.fixPath,
    ).toContain("/accounts");

    // Partner sees their own private issues under view=mine
    const partnerMine = await withScope(
      partnerCtx,
      (tx) =>
        getDataHealth(tx, "mine", { from: "2024-01-01", to: "2024-03-18" }),
      { pool: appPool },
    );
    expect(
      partnerMine.value?.some((i) => i.resourceId === partnerPrivIds.pAccId),
    ).toBe(true);
    expect(
      partnerMine.value?.some((i) => i.resourceId === partnerPrivIds.pDocId),
    ).toBe(true);

    // Now DISABLE receipts_invoices & investments_net_worth (data remains in DB) ->
    // data-health MUST NOT leak hidden document/lot/trade/gap IDs or symbols, and MUST link to /onboarding settings!
    await withScope(
      ownerHhCtx,
      (tx) => setEnabledModules(tx, ["data_health"]),
      { pool: appPool },
    );

    const maskedRes = await app.inject({
      method: "GET",
      url: "/api/v1/data-health?view=all&from=2024-01-01&to=2024-03-18",
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": wsId,
      },
    });
    expect(maskedRes.statusCode).toBe(200);
    const maskedHealth = DataHealthResponseSchema.parse(maskedRes.json());
    const maskedRaw = JSON.stringify(maskedHealth);

    expect(maskedRaw).not.toContain(seededIds.docId);
    expect(maskedRaw).not.toContain(seededIds.lotId);
    expect(maskedRaw).not.toContain(seededIds.sellTradeId);
    expect(maskedRaw).not.toContain(seededIds.marketGapId);
    expect(maskedRaw).not.toContain(seededIds.byokGapId);
    expect(maskedRaw).not.toContain(seededIds.valRunId);
    expect(maskedRaw).not.toContain("AAPL");

    const disabledSourceIssues = maskedHealth.value.filter(
      (i) => i.code === "SOURCE_MODULE_DISABLED",
    );
    expect(disabledSourceIssues.length).toBeGreaterThanOrEqual(2);
    for (const issue of disabledSourceIssues) {
      expect(issue.fixPath).toMatch(/^\/onboarding\?module=/);
    }
    for (const issue of maskedHealth.value) {
      expect(isAllowedFixPath(issue.fixPath, ["data_health"])).toBe(true);
    }
  }, 60_000);

  it("exports only visible statement_coverage rows and restores statement_coverage cleanly into a fresh workspace", async () => {
    const srcOwner = await signUpUser("cov-export-src");
    const dstOwner = await signUpUser("cov-export-dst");

    await withScope(
      srcOwner.ctx,
      (tx) => setEnabledModules(tx, ["data_health"]),
      { pool: appPool },
    );

    const accId = await createAccountHttp(srcOwner, {
      name: "Archive Checking",
      openingBalanceMinor: "10000",
      openingBalanceOn: "2024-01-01",
    });

    await previewAndCommitCsv(srcOwner, {
      accountId: accId,
      rows: [["2024-01-12", "Store", "Item 1", "-10.00", "PLN", "arc-jan-1"]],
      statementPeriod: {
        fromDay: "2024-01-01",
        toDay: "2024-01-31",
        closingMinor: "9000",
        confirmed: true,
      },
    });
    await previewAndCommitCsv(srcOwner, {
      accountId: accId,
      rows: [["2024-03-12", "Store", "Item 3", "-20.00", "PLN", "arc-mar-1"]],
      statementPeriod: {
        fromDay: "2024-03-01",
        toDay: "2024-03-31",
        closingMinor: "7000",
        confirmed: true,
      },
    });

    const stream = exportAll(srcOwner.ctx, {
      view: "all",
      pool: appPool,
      bootstrapDb: bootstrapPool,
      keyring,
    });
    const zipBytes = await collectAsyncIterable(stream);

    const plan = await planRestore(dstOwner.ctx, zipBytes, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: true,
      keyring,
    });
    expect(plan.counts.statement_coverage).toBe(2);

    await withScope(
      dstOwner.ctx,
      (tx) =>
        restoreArchive(tx, dstOwner.ctx, zipBytes, plan.digest, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          includePrivate: true,
          includeShared: true,
          keyring,
        }),
      { pool: appPool },
    );

    // Enable data_health in restored workspace and verify exact same Feb 2024 gap!
    await withScope(
      dstOwner.ctx,
      (tx) => setEnabledModules(tx, ["data_health"]),
      { pool: appPool },
    );

    const restoredReport = await withScope(
      dstOwner.ctx,
      (tx) =>
        getDataHealth(tx, "all", { from: "2024-01-01", to: "2024-04-01" }),
      { pool: appPool },
    );
    const restoredGap = restoredReport.value?.find(
      (i) => i.code === "STATEMENT_GAP",
    );
    expect(restoredGap?.period).toEqual({
      from: "2024-02-01",
      to: "2024-03-01",
    });
  }, 60_000);

  it("handles review regressions: healthy multi-source confirmations vs same-source conflicts, forward/reverse splits, baseCurrency-constrained FX market_gaps, and strict confirmed===true on import commit", async () => {
    const owner = await signUpUser("reg-owner");
    const sharedScope = await loadScope(owner.workspaceId, "shared");

    await withScope(
      owner.ctx,
      (tx) =>
        setEnabledModules(tx, ["data_health", "investments_net_worth"]),
      { pool: appPool },
    );

    const plnAcc = await createAccountHttp(owner, {
      name: "Reg PLN Checking",
      currency: "PLN",
      openingBalanceMinor: "100000",
      openingBalanceOn: "2024-01-01",
    });
    const eurAcc = await createAccountHttp(owner, {
      name: "Reg EUR Checking",
      currency: "EUR",
      openingBalanceMinor: "50000",
      openingBalanceOn: "2024-01-01",
    });

    // Finding 6: Omitted `confirmed` in statementPeriod on /commit MUST NOT persist statement_coverage
    const omittedConfirmCommit = await previewAndCommitCsv(owner, {
      accountId: plnAcc,
      rows: [["2024-01-15", "Market", "Shop", "-25.00", "PLN", "omit-conf-1"]],
      statementPeriod: {
        fromDay: "2024-01-01",
        toDay: "2024-01-31",
        closingMinor: "97500",
      },
    });
    expect(omittedConfirmCommit.statementCoverage).toBeNull();

    // Seed Findings 1, 2, 3 cleanly in DB
    const regIds = await withScope(
      owner.ctx,
      async (tx) => {
        // Finding 1a: Healthy multi-source confirmed transaction (CSV + MT940 + PSD2 + raw 64-hex fingerprint)
        const healthyTxRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source, source_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2024-02-05', -5000, 'PLN', 'Grocery', 'Weekly', 'import', 'csv-healthy-1')
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            plnAcc,
          ],
        );
        const healthyTxId = healthyTxRes.rows[0]!.id;

        await tx.client.query(
          `INSERT INTO public.booking_confirmations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, batch_id, source, source_ref
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'import:csv', 'csv-healthy-1'),
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'import:mt940', 'mt940-healthy-1'),
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'enable_banking', 'eb-healthy-1'),
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'enable_banking', $5::text)`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            healthyTxId,
            "a".repeat(64),
          ],
        );

        // Finding 1b: Real same-source conflicting source_ref values -> MUST trigger IMPORT_CONFIRMATION_CONFLICT
        const conflictTxRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source, source_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2024-02-06', -6000, 'PLN', 'Utility', 'Bill', 'enable_banking', 'eb-orig-1')
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            plnAcc,
          ],
        );
        const conflictTxId = conflictTxRes.rows[0]!.id;

        await tx.client.query(
          `INSERT INTO public.booking_confirmations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, batch_id, source, source_ref
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'enable_banking', 'eb-orig-1'),
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'enable_banking', 'eb-conflict-2')`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            conflictTxId,
          ],
        );

        // Finding 2: Forward 4:1 split (no gap) & reverse 1:10 split oversell (triggers COST_BASIS_GAP)
        const portRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, tax_wrapper, asset_class, currency
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Split Portfolio', 'taxable', 'equity', 'USD')
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
          ],
        );
        const portfolioId = portRes.rows[0]!.id;

        const fwdInstRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
           VALUES ('US0000000001', 'XNAS', 'SPLITFWD', 'Forward Split Corp', 'equity', 'USD', 4)
           RETURNING id`,
        );
        const fwdInstId = fwdInstRes.rows[0]!.id;

        const revInstRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
           VALUES ('US0000000002', 'XNAS', 'SPLITREV', 'Reverse Split Corp', 'equity', 'USD', 4)
           RETURNING id`,
        );
        const revInstId = revInstRes.rows[0]!.id;

        // Forward split: buy 1 -> 4:1 split -> sell 4 (zero COST_BASIS_GAP!)
        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
             qty_atoms, qty_scale, gross_minor, gross_currency, status
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'buy', '2024-02-01T10:00:00Z', 0, '2024-02-01', 10000, 4, 40000, 'USD', 'active'),
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'sell', '2024-02-20T10:00:00Z', 0, '2024-02-20', 40000, 4, 44000, 'USD', 'active')`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            portfolioId,
            fwdInstId,
          ],
        );
        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
             split_n, split_d, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'split', '2024-02-10T10:00:00Z', 0, '2024-02-10', 4, 1, 'active')`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            portfolioId,
            fwdInstId,
          ],
        );

        // Reverse split oversell: buy 10 -> 1:10 split (=1 share) -> sell 5 (MUST trigger COST_BASIS_GAP!)
        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
             qty_atoms, qty_scale, gross_minor, gross_currency, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'buy', '2024-02-01T10:00:00Z', 0, '2024-02-01', 100000, 4, 50000, 'USD', 'active')`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            portfolioId,
            revInstId,
          ],
        );
        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
             split_n, split_d, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'split', '2024-02-10T10:00:00Z', 0, '2024-02-10', 1, 10, 'active')`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            portfolioId,
            revInstId,
          ],
        );
        const revSellRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
             qty_atoms, qty_scale, gross_minor, gross_currency, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'sell', '2024-02-20T10:00:00Z', 0, '2024-02-20', 50000, 4, 25000, 'USD', 'active')
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            portfolioId,
            revInstId,
          ],
        );
        const revSellId = revSellRes.rows[0]!.id;

        // Finding 3: Global market_gaps FX rows: EUR/JPY (unrelated to PLN workspace) vs EUR/PLN (relevant!)
        const unrelatedFxRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.market_gaps (
             source, gap_kind, from_currency, to_currency, requested_day, mode, status
           )
           VALUES ('ecb', 'fx', 'EUR', 'JPY', '2024-02-14', 'ledger', 'pending')
           RETURNING id`,
        );
        const relevantFxRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.market_gaps (
             source, gap_kind, from_currency, to_currency, requested_day, mode, status
           )
           VALUES ('nbp', 'fx', 'EUR', 'PLN', '2024-02-14', 'ledger', 'pending')
           RETURNING id`,
        );

        return {
          healthyTxId,
          conflictTxId,
          revSellId,
          unrelatedFxGapId: unrelatedFxRes.rows[0]!.id,
          relevantFxGapId: relevantFxRes.rows[0]!.id,
        };
      },
      { pool: appPool },
    );

    const report = await withScope(
      owner.ctx,
      (tx) =>
        getDataHealth(tx, "all", { from: "2024-01-01", to: "2024-04-01" }),
      { pool: appPool },
    );
    const issues = report.value ?? [];

    // Finding 6: plnAcc still has unknown coverage (omitted confirmed was not persisted)
    expect(
      report.accountCoverage.find((a) => a.accountId === plnAcc)?.status,
    ).toBe("unknown");

    // Finding 1: healthy multi-source confirmation -> NO conflict; same-source conflicting refs -> conflict!
    expect(
      issues.some(
        (i) =>
          i.code === "IMPORT_CONFIRMATION_CONFLICT" &&
          i.resourceId === regIds.healthyTxId,
      ),
    ).toBe(false);
    expect(
      issues.some(
        (i) =>
          i.code === "IMPORT_CONFIRMATION_CONFLICT" &&
          i.resourceId === regIds.conflictTxId,
      ),
    ).toBe(true);

    // Finding 2: forward 4:1 split -> NO COST_BASIS_GAP; reverse 1:10 split oversell -> COST_BASIS_GAP!
    expect(
      issues.some(
        (i) => i.code === "COST_BASIS_GAP" && i.params.symbol === "SPLITFWD",
      ),
    ).toBe(false);
    expect(
      issues.some(
        (i) =>
          i.code === "COST_BASIS_GAP" &&
          i.resourceId === regIds.revSellId &&
          i.params.reason === "UNCOVERED_SELL",
      ),
    ).toBe(true);

    // Finding 3: EUR/JPY FX gap NOT leaked to PLN workspace; EUR/PLN FX gap IS reported (both unfiltered & accountId-filtered)
    expect(
      issues.some((i) => i.resourceId === regIds.unrelatedFxGapId),
    ).toBe(false);
    expect(
      issues.some(
        (i) =>
          i.code === "MARKET_GAP" && i.resourceId === regIds.relevantFxGapId,
      ),
    ).toBe(true);

    const eurAccReport = await withScope(
      owner.ctx,
      (tx) =>
        getDataHealth(
          tx,
          "all",
          { from: "2024-01-01", to: "2024-04-01" },
          { accountId: eurAcc },
        ),
      { pool: appPool },
    );
    const eurIssues = eurAccReport.value ?? [];
    expect(
      eurIssues.some((i) => i.resourceId === regIds.unrelatedFxGapId),
    ).toBe(false);
    expect(
      eurIssues.some(
        (i) =>
          i.code === "MARKET_GAP" && i.resourceId === regIds.relevantFxGapId,
      ),
    ).toBe(true);
  }, 60_000);

  it("wires DataHealth.tsx, main.tsx, and EN/PL dataHealth locales without numeric scores or raw CSS violations", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const dataHealthSrc = await fs.readFile(
      path.join(repoRoot, "apps/web/src/features/DataHealth.tsx"),
      "utf8",
    );
    const mainSrc = await fs.readFile(
      path.join(repoRoot, "apps/web/src/main.tsx"),
      "utf8",
    );

    expect(dataHealthSrc).not.toMatch(/\bstyle=/);
    expect(dataHealthSrc).not.toMatch(
      /text-muted-foreground|destructive|text-primary|text-foreground/,
    );
    expect(dataHealthSrc).toContain("resolveNextAppliedDateRange");
    expect(dataHealthSrc).not.toMatch(/setFromDay\(payload\.period\.from\)/);
    expect(mainSrc).toContain('ensureNamespacesLoaded(["dataHealth"])');
    expect(mainSrc).toContain('"/data-health"');
  });

  it("[Block A2 I4] accurately counts distinct unreversed effects after repeated safe rollbacks, enforces EOD period containment, and suppresses out-of-window SOURCE_MODULE_DISABLED", async () => {
    const owner = await signUpUser("I4DataHealthHardening");
    await withScope(
      owner.ctx,
      (tx) => setEnabledModules(tx, ["data_health"]),
      { pool: appPool },
    );
    const accId = await createAccountHttp(owner, {
      name: "I4 Checking",
      currency: "PLN",
      openingBalanceOn: "2024-02-01",
      openingBalanceMinor: "100000",
    });

    // 1. Repeated safe rollbacks on a 3-row batch:
    //    Row 0 = clean, Row 1 = temporarily tagged then untagged, Row 2 = edited permanently!
    const committed = await previewAndCommitCsv(owner, {
      accountId: accId,
      rows: [
        ["2024-03-05", "Shop A", "Row 0", "-10.00", "PLN", "I4-R0"],
        ["2024-03-06", "Shop B", "Row 1", "-20.00", "PLN", "I4-R1"],
        ["2024-03-07", "Shop C", "Row 2", "-30.00", "PLN", "I4-R2"],
      ],
    });
    const tx1Id = committed.postedIds[1]!;
    const tx2Id = committed.postedIds[2]!;

    // Tag tx1 and edit tx2 so safe rollback #1 reverses 1 (tx0) and blocks 2 (tx1, tx2)
    const tagRes = await app.inject({
      method: "POST",
      url: "/api/v1/tags",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `i4-tag-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { name: "I4TempTag" },
    });
    expect(tagRes.statusCode).toBe(201);
    const tagId = (tagRes.json() as { tag: { id: string } }).tag.id;

    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/v1/transactions/${tx1Id}/tags`,
          headers: {
            origin: baseUrl,
            cookie: toCookieHeader(owner.jar),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `i4-put1-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: { tagIds: [tagId] },
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/v1/transactions/${tx2Id}`,
          headers: {
            origin: baseUrl,
            cookie: toCookieHeader(owner.jar),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `i4-edit-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: { revision: "1", title: "Permanently edited row 2" },
        })
      ).statusCode,
    ).toBe(200);

    const plan1 = (
      await app.inject({
        method: "GET",
        url: `/api/v1/imports/${committed.batch.id}/rollback`,
        headers: { cookie: toCookieHeader(owner.jar) },
      })
    ).json() as { digest: string };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/imports/${committed.batch.id}/rollback`,
          headers: {
            origin: baseUrl,
            cookie: toCookieHeader(owner.jar),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `i4-rb1-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: { digest: plan1.digest, mode: "safe" },
        })
      ).statusCode,
    ).toBe(200);

    // Untag tx1 -> safe rollback #2 reverses tx1 (reversed=1, blocked=1).
    // Historically SUM(irv.blocked_count) = 2 + 1 = 3, whereas DISTINCT retained effects is strictly 1!
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/v1/transactions/${tx1Id}/tags`,
          headers: {
            origin: baseUrl,
            cookie: toCookieHeader(owner.jar),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `i4-put2-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: { tagIds: [] },
        })
      ).statusCode,
    ).toBe(200);

    const plan2 = (
      await app.inject({
        method: "GET",
        url: `/api/v1/imports/${committed.batch.id}/rollback`,
        headers: { cookie: toCookieHeader(owner.jar) },
      })
    ).json() as { digest: string };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/imports/${committed.batch.id}/rollback`,
          headers: {
            origin: baseUrl,
            cookie: toCookieHeader(owner.jar),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `i4-rb2-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: { digest: plan2.digest, mode: "safe" },
        })
      ).statusCode,
    ).toBe(200);

    // 2. Commit a statement covering [2024-02-01, 2024-04-15] with an INTENTIONALLY mismatched
    //    closingMinor on 2024-04-15 (outside [2024-03-01, 2024-04-01)!)
    await previewAndCommitCsv(owner, {
      accountId: accId,
      rows: [
        ["2024-04-10", "April Shop", "April entry", "-5.00", "PLN", "I4-APR-1"],
      ],
      statementPeriod: {
        fromDay: "2024-02-01",
        toDay: "2024-04-15",
        closingMinor: "1234567",
        confirmed: true,
      },
    });

    // 3. Seed an active stale valuation run (to_day = 2024-01-03) while investments_net_worth is DISABLED!
    //    For weekend period [2024-01-06, 2024-01-08), defaultExpectedSession is Friday 2024-01-05,
    //    so stalePeriod = [2024-01-04, 2024-01-06) does NOT overlap [2024-01-06, 2024-01-08)!
    await withScope(
      owner.ctx,
      async (tx) => {
        const scRes = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: "private" | "shared";
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility
           FROM public.accounts
           WHERE id = $1::uuid`,
          [accId],
        );
        const s = scRes.rows[0]!;
        await tx.client.query(
          `INSERT INTO public.valuation_runs (
             workspace_id, scope_id, owner_user_id, visibility,
             generation, state, base_currency, from_day, to_day, source_revision, membership_epoch,
             missing_count, missing_summary, is_active, published_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             1, 'published', 'PLN', DATE '2024-01-01', DATE '2024-01-03', 'rev-i4', 1,
             0, '[]'::jsonb, true, now()
           )`,
          [s.workspace_id, s.scope_id, s.owner_user_id, s.visibility],
        );
      },
      { pool: appPool },
    );

    // Query [2024-03-01, 2024-04-01):
    // - IMPORT_PARTIAL_ROLLBACK MUST report reversedCount: 2, blockedCount: 1 (NOT 3!)
    // - BALANCE_UNRECONCILED for 2024-04-15 MUST NOT appear (sc.to_day >= 2024-04-01!)
    const marchHealth = await withScope(
      owner.ctx,
      (tx) => getDataHealth(tx, "all", { from: "2024-03-01", to: "2024-04-01" }),
      { pool: appPool },
    );
    const partialIssue = (marchHealth.value ?? []).find(
      (i) =>
        i.code === "IMPORT_PARTIAL_ROLLBACK" &&
        i.resourceId === committed.batch.id,
    );
    expect(partialIssue).toBeDefined();
    expect(partialIssue!.params.reversedCount).toBe(2);
    expect(partialIssue!.params.blockedCount).toBe(1);

    expect(
      (marchHealth.value ?? []).some((i) => i.code === "BALANCE_UNRECONCILED"),
    ).toBe(false);

    // Query [2024-04-01, 2024-05-01): BALANCE_UNRECONCILED for 2024-04-15 MUST appear!
    const aprilHealth = await withScope(
      owner.ctx,
      (tx) => getDataHealth(tx, "all", { from: "2024-04-01", to: "2024-05-01" }),
      { pool: appPool },
    );
    expect(
      (aprilHealth.value ?? []).some(
        (i) => i.code === "BALANCE_UNRECONCILED" && i.params.asOfDay === "2024-04-15",
      ),
    ).toBe(true);

    // Query non-overlapping weekend window [2024-01-06, 2024-01-08) with investments_net_worth disabled:
    // defaultExpectedSession = 2024-01-05 -> stalePeriod = [2024-01-04, 2024-01-06) does NOT overlap
    // [2024-01-06, 2024-01-08), so SOURCE_MODULE_DISABLED MUST NOT be spuriously emitted!
    const weekendHealth = await withScope(
      owner.ctx,
      (tx) =>
        getDataHealth(tx, "all", { from: "2024-01-06", to: "2024-01-08" }),
      { pool: appPool },
    );
    expect(
      (weekendHealth.value ?? []).some(
        (i) => i.code === "SOURCE_MODULE_DISABLED",
      ),
    ).toBe(false);

    // Query overlapping window [2024-01-01, 2024-01-08) -> DOES overlap stalePeriod, so
    // SOURCE_MODULE_DISABLED IS emitted!
    const janWeekHealth = await withScope(
      owner.ctx,
      (tx) =>
        getDataHealth(tx, "all", { from: "2024-01-01", to: "2024-01-08" }),
      { pool: appPool },
    );
    expect(
      (janWeekHealth.value ?? []).some(
        (i) => i.code === "SOURCE_MODULE_DISABLED",
      ),
    ).toBe(true);
  }, 60_000);
});
