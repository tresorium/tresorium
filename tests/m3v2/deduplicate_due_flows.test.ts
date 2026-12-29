import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  loadDue,
  loadDueWithMeta,
} from "../../apps/api/src/occurrences.js";
import { blockers } from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  applyPersistedOccurrenceToList,
  applyPersistedOccurrenceToSelection,
  executeOccurrenceMatch,
  filterMatchCandidateTransactions,
  type MatchableOccurrence,
  type MatchCandidateTransaction,
  MatchDialogSessionGuard,
  type MatchFetcher,
  openMatchDialogLifecycle,
  submitMatchDialogLifecycle,
} from "../../apps/web/src/features/forecastMatchController.js";
import { CreateFlowOccurrenceBodySchema } from "../../packages/contracts/src/index.js";
import {
  type Due,
  mergeDue,
  type PriceProvider,
  type Scope,
} from "../../packages/core/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { upsertMarketQuote } from "../../packages/providers/src/fx.js";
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
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

describe("M3v2-11 · Pure Due deduplication via mergeDue (unit)", () => {
  it("deduplicates a premium and subscription sharing one key (-12300n) into one item, excludes it from future once paid or cancelled, and keeps two independent same-amount premiums separate", () => {
    const premiumDue: Due = {
      source: "premium",
      sourceId: "11111111-1111-4111-8111-111111111111",
      key: "policy:auto-oc-2026:1",
      due: "2026-05-15",
      amount: { minor: -12300n, currency: "PLN" },
      state: "planned",
    };
    const subscriptionDue: Due = {
      source: "subscription",
      sourceId: "22222222-2222-4222-8222-222222222222",
      key: "policy:auto-oc-2026:1",
      due: "2026-05-15",
      amount: { minor: -12300n, currency: "PLN" },
      state: "planned",
    };

    const mergedPlanned = mergeDue([premiumDue, subscriptionDue]);
    expect(mergedPlanned).toHaveLength(1);
    expect(mergedPlanned[0]!.key).toBe("policy:auto-oc-2026:1");
    expect(mergedPlanned[0]!.due).toBe("2026-05-15");
    expect(mergedPlanned[0]!.amount).toEqual({
      minor: -12300n,
      currency: "PLN",
    });
    expect(mergedPlanned[0]!.state).toBe("planned");

    // Once paid, settled payment wins over planned regardless of input order, and future is empty!
    const paidOccurrence: Due = {
      ...premiumDue,
      state: "paid",
    };
    const mergedPaidAB = mergeDue([subscriptionDue, paidOccurrence]);
    const mergedPaidBA = mergeDue([paidOccurrence, subscriptionDue]);
    expect(mergedPaidAB).toHaveLength(1);
    expect(mergedPaidAB[0]!.state).toBe("paid");
    expect(mergedPaidBA).toEqual(mergedPaidAB);
    const future = mergedPaidAB.filter((item) => item.state === "planned");
    expect(future).toEqual([]);

    // Cancelled also beats planned and disappears from future!
    const cancelledOccurrence: Due = {
      ...premiumDue,
      state: "cancelled",
    };
    const mergedCancelled = mergeDue([subscriptionDue, cancelledOccurrence]);
    expect(mergedCancelled).toHaveLength(1);
    expect(mergedCancelled[0]!.state).toBe("cancelled");
    expect(mergedCancelled.filter((item) => item.state === "planned")).toEqual(
      [],
    );

    // Paid beats cancelled
    const mergedPaidVsCancelled = mergeDue([
      cancelledOccurrence,
      paidOccurrence,
    ]);
    expect(mergedPaidVsCancelled).toHaveLength(1);
    expect(mergedPaidVsCancelled[0]!.state).toBe("paid");

    // Two independent premiums with the EXACT same amount (-12300n) and due day stay TWO items!
    const secondPremium: Due = {
      source: "premium",
      sourceId: "33333333-3333-4333-8333-333333333333",
      key: "policy:auto-nnw-2026:1",
      due: "2026-05-15",
      amount: { minor: -12300n, currency: "PLN" },
      state: "planned",
    };
    const independentMerged = mergeDue([premiumDue, secondPremium]);
    expect(independentMerged).toHaveLength(2);
    expect(independentMerged.map((d) => d.key)).toEqual([
      "policy:auto-nnw-2026:1",
      "policy:auto-oc-2026:1",
    ]);
    expect(independentMerged.map((d) => d.amount.minor)).toEqual([
      -12300n,
      -12300n,
    ]);

    // Same key on two distinct due dates stays TWO items!
    const nextMonthOccurrence: Due = {
      ...premiumDue,
      due: "2026-06-15",
    };
    const twoMonths = mergeDue([nextMonthOccurrence, premiumDue]);
    expect(twoMonths).toHaveLength(2);
    expect(twoMonths.map((d) => d.due)).toEqual(["2026-05-15", "2026-06-15"]);
  });
});

describe("M3v2-11 · Forecast deduplication, loans, match, rollback protection, module gate, and export/restore", () => {
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;
  const origin = "http://localhost:3211";

  const mockFxProvider: PriceProvider = {
    async spot(instrument, currency) {
      if (
        (instrument === "EUR" || instrument === "EUR/PLN") &&
        currency === "PLN"
      ) {
        return {
          instrument: "EUR/PLN",
          currency: "PLN",
          value: { n: 4n, d: 1n },
          at: "2026-04-01T12:00:00.000Z",
          source: "nbp_table_a",
          basis: "fixing",
        };
      }
      throw new Error(`No mock FX spot quote for ${instrument}/${currency}`);
    },
    async history(instrument, currency, _from, to) {
      if (
        (instrument === "EUR" || instrument === "EUR/PLN") &&
        currency === "PLN"
      ) {
        return [
          {
            instrument: "EUR/PLN",
            currency: "PLN",
            value: { n: 4n, d: 1n },
            at: `${to}T12:00:00.000Z`,
            source: "nbp_table_a",
            basis: "fixing",
          },
        ];
      }
      return [];
    },
  };

  async function signUp(name: string): Promise<{
    userId: string;
    email: string;
    password: string;
    cookie: string;
    csrfToken: string;
    jar: Map<string, string>;
  }> {
    const email = `m3v211-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `Occur!-${crypto.randomBytes(6).toString("hex")}`;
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
      `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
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
      password,
      cookie: toCookieHeader(jar),
      csrfToken,
      jar,
    };
  }

  function mutatingHeaders(
    user: { cookie: string; csrfToken: string },
    workspaceId: string,
    idempotencyKey?: string,
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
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

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      verifyMigrations: false,
      rateLimit: false,
      scopePool: appPool,
      keyring,
      fxOptions: {
        nbpProvider: mockFxProvider,
        ecbProvider: mockFxProvider,
      },
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        rateLimitEnabled: false,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("deduplicates scheduled_flows, subscriptions, and loan installments across 1/3/6/12M horizons, excludes prepaid matched occurrences from future and variable baseline, protects matched tx in rollback blockers even when disabled, and round-trips export/restore", async () => {
    const owner = await signUp("Forecast Dedup Owner");
    const member = await signUp("Forecast Dedup Member");
    const viewer = await signUp("Forecast Dedup Viewer");
    const outsider = await signUp("Forecast Outsider");

    const hh = await createHouseholdWorkspace(
      owner.userId,
      {
        name: "M3v2-11 Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = hh.workspace.id;

    const invMember = await invite(hh.ctx, member.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(member.userId, invMember, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    const invViewer = await invite(hh.ctx, viewer.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewer.userId, invViewer, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    // Enable subscriptions_cards, investments_net_worth (for loans), household
    const enableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(owner, wsId, `mod-${crypto.randomUUID()}`),
      payload: {
        enabledModules: [
          "subscriptions_cards",
          "investments_net_worth",
          "household",
        ],
      },
    });
    expect(enableRes.statusCode).toBe(200);

    await upsertMarketQuote(adminPool, {
      instrument: "EUR/PLN",
      currency: "PLN",
      effectiveDay: "2026-04-01",
      value: { n: 4n, d: 1n },
      at: "2026-04-01T12:00:00.000Z",
      source: "nbp_table_a",
      basis: "fixing",
      tableNumber: null,
    });

    // 1. Create shared checking account (opening 200000 PLN on 2026-01-01) and private account for cross-scope tests
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: mutatingHeaders(owner, wsId, `acc-${crypto.randomUUID()}`),
      payload: {
        name: "Shared Main",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "200000",
        openingBalanceOn: "2026-01-01",
        visibility: "shared",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const sharedAccId = (accRes.json() as { account: { id: string } }).account
      .id;

    const ownerPrivAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: mutatingHeaders(owner, wsId, `pacc-${crypto.randomUUID()}`),
      payload: {
        name: "Owner Private",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "50000",
        openingBalanceOn: "2026-01-01",
        visibility: "private",
      },
    });
    expect(ownerPrivAccRes.statusCode).toBe(201);
    const ownerPrivAccId = (
      ownerPrivAccRes.json() as { account: { id: string } }
    ).account.id;

    // 2. Create payment method + active subscriptions:
    //    - Shared OC subscription (-12300 PLN yearly, due 2026-05-15) -> will share key with scheduled_flow!
    //    - EUR cloud subscription (-1000 EUR monthly, due 2026-04-12 -> -4000 PLN converted once!)
    const pmRes = await app.inject({
      method: "POST",
      url: "/api/v1/payment-methods",
      headers: mutatingHeaders(owner, wsId, `pm-${crypto.randomUUID()}`),
      payload: {
        accountId: sharedAccId,
        label: "Shared Card",
        kind: "virtual",
        last4: "1234",
      },
    });
    expect(pmRes.statusCode).toBe(201);
    const pmId = (pmRes.json() as { paymentMethod: { id: string } })
      .paymentMethod.id;

    const ocSubRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: mutatingHeaders(owner, wsId, `sub-oc-${crypto.randomUUID()}`),
      payload: {
        paymentMethodId: pmId,
        payee: "PZU Auto",
        label: "Polisa OC Sub",
        amountMinor: "12300",
        currency: "PLN",
        cadence: "yearly",
        anchorDay: 15,
        anchorMonth: 5,
        nextDueOn: "2026-05-15",
      },
    });
    expect(ocSubRes.statusCode).toBe(201);
    const ocSubId = (ocSubRes.json() as { subscription: { id: string } })
      .subscription.id;

    const eurSubRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: mutatingHeaders(owner, wsId, `sub-eur-${crypto.randomUUID()}`),
      payload: {
        paymentMethodId: pmId,
        payee: "Cloud EU",
        label: "Cloud EU",
        amountMinor: "1000",
        currency: "EUR",
        cadence: "monthly",
        anchorDay: 12,
        nextDueOn: "2026-04-12",
      },
    });
    expect(eurSubRes.statusCode).toBe(201);

    // 3. Create scheduled flows:
    //    - Monthly Salary (+100000 PLN, kind=income -> sign +100000n!)
    //    - Polisa OC Manual (12300 PLN, kind=expense -> sign -12300n, due 2026-05-15 -> shared key with ocSubId!)
    //    - Polisa NNW Independent (12300 PLN, kind=expense -> sign -12300n, due 2026-05-15 -> distinct key, MUST NOT merge!)
    const salarySfRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `sf-sal-${crypto.randomUUID()}`),
      payload: {
        accountId: sharedAccId,
        label: "Salary",
        kind: "income",
        amountMinor: "100000",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 5,
        startOn: "2026-04-05",
      },
    });
    expect(salarySfRes.statusCode).toBe(201);

    const ocSfRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `sf-oc-${crypto.randomUUID()}`),
      payload: {
        accountId: sharedAccId,
        label: "Polisa OC",
        kind: "expense",
        amountMinor: "12300",
        currency: "PLN",
        cadence: "once",
        startOn: "2026-05-15",
      },
    });
    expect(ocSfRes.statusCode).toBe(201);
    const ocSfId = (ocSfRes.json() as { scheduledFlow: { id: string } })
      .scheduledFlow.id;

    const nnwSfRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `sf-nnw-${crypto.randomUUID()}`),
      payload: {
        accountId: sharedAccId,
        label: "Polisa NNW",
        kind: "expense",
        amountMinor: "12300",
        currency: "PLN",
        cadence: "once",
        startOn: "2026-05-15",
      },
    });
    expect(nnwSfRes.statusCode).toBe(201);

    // 4. Create active 6-month 0% loan (60000 PLN, startedOn 2026-03-10 -> 6 installments of -10000 PLN on Apr..Sep 10)
    const loanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: mutatingHeaders(owner, wsId, `loan-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        name: "Equipment 0% Loan",
        loanKind: "other",
        currency: "PLN",
        principalMinor: "60000",
        annualRateBps: 0,
        termMonths: 6,
        prepaymentMode: "shorten",
        startedOn: "2026-03-10",
      },
    });
    expect(loanRes.statusCode).toBe(201);
    const loanId = (loanRes.json() as { loan: { id: string } }).loan.id;

    // 5. Link ocSfId + ocSubId under ONE shared occurrence key on 2026-05-15 via POST /api/v1/forecast/occurrences
    const createOccRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `occ-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: "policy:auto-oc-2026:1",
        dueOn: "2026-05-15",
        amountMinor: "-12300",
        currency: "PLN",
        scheduledFlowId: ocSfId,
        subscriptionId: ocSubId,
      },
    });
    expect(createOccRes.statusCode, createOccRes.body).toBe(201);
    const sharedOcc = (
      createOccRes.json() as {
        occurrence: { id: string; occurrenceKey: string; state: string; revision: string };
      }
    ).occurrence;
    expect(sharedOcc.occurrenceKey).toBe("policy:auto-oc-2026:1");
    expect(sharedOcc.state).toBe("planned");

    // 6. Verify direct loadDue(tx, scope, period) returns deduplicated Due[]
    const sharedScope = await loadScope(wsId, "shared");
    const loadedDue = await withScope(
      hh.ctx,
      (tx) =>
        loadDue(tx, sharedScope, { from: "2026-04-01", to: "2026-07-01" }),
      { pool: appPool },
    );
    const may15Items = loadedDue.filter((d) => d.due === "2026-05-15");
    // Exactly TWO items on 2026-05-15: 1 deduplicated Polisa OC + 1 independent Polisa NNW (NOT 3!)
    expect(may15Items).toHaveLength(2);
    expect(
      may15Items.filter((d) => d.key === "policy:auto-oc-2026:1"),
    ).toHaveLength(1);
    expect(loadedDue.filter((d) => d.source === "loan")).toHaveLength(3);

    // 7. Verify ALL 4 horizons (1, 3, 6, 12) via GET /api/v1/forecast (no historical variable spending yet -> var = 0)
    //    Opening = 200000
    //    Each month M1..M6: +100000 (salary) - 4000 (EUR sub) - 10000 (loan) = +86000
    //    Month 2 additionally: -12300 (deduplicated OC, ONCE!) - 12300 (independent NNW) = -24600 -> +61400
    //    Months M7..M12 (loan finished after 6 payments!): +100000 (salary) - 4000 (EUR sub) = +96000
    const expected12: string[] = [];
    let bal = 200000n;
    for (let m = 1; m <= 12; m += 1) {
      bal += 100000n; // salary
      bal -= 4000n; // Cloud EU 1000 EUR * 4
      if (m <= 6) bal -= 10000n; // 6-month loan
      if (m === 2) bal -= 12300n + 12300n; // 1 deduplicated OC + 1 independent NNW
      expected12.push(bal.toString(10));
    }

    for (const h of [1, 3, 6, 12] as const) {
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/forecast?months=${h}&view=ours&asOf=2026-04-01`,
        headers: { cookie: owner.cookie, "x-workspace-id": wsId },
      });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as {
        months: number;
        openingBalanceMinor: string;
        base: string[];
        activeLoanCount: number;
        points: Array<{
          month: number;
          loanInstallmentsMinor: string;
        }>;
        occurrences: Array<{
          id: string | null;
          source: string;
          sourceId: string;
          key: string;
          due: string;
          month: number;
          state: string;
          amount: { minor: string; currency: string };
          baseAmountMinor: string | null;
        }>;
      };
      expect(body.months).toBe(h);
      expect(body.openingBalanceMinor).toBe("200000");
      expect(body.activeLoanCount).toBe(1);
      expect(body.base).toEqual(expected12.slice(0, h));
      expect(body.points[0]!.month).toBe(1);
      expect(body.points[0]!.loanInstallmentsMinor).toBe("-10000");
      if (h === 12) {
        expect(body.points[5]!.loanInstallmentsMinor).toBe("-10000");
        expect(body.points[6]!.loanInstallmentsMinor).toBe("0");
      }
      if (h >= 3) {
        const ocOccs = body.occurrences.filter(
          (o) => o.key === "policy:auto-oc-2026:1",
        );
        expect(ocOccs).toHaveLength(1);
        expect(ocOccs[0]!.state).toBe("planned");
        expect(ocOccs[0]!.month).toBe(2);
        expect(ocOccs[0]!.amount).toEqual({ minor: "-12300", currency: "PLN" });
        expect(ocOccs[0]!.baseAmountMinor).toBe("-12300");
      }
    }

    // 8. Import historical transactions via CSV batch (so we can test BOTH prepaid baseline exclusion AND rollback blockers!):
    //    - Variable groceries: -6000 (2026-01-10), -6000 (2026-02-10), -6000 (2026-03-10) -> true avg = 6000/mo
    //    - Prepaid Polisa OC payment: -12300 (2026-03-20, payee "Ubezpieczyciel X" — different name from flow/sub!)
    //    - Unrelated tx: -1500 (2026-03-22) -> safe to reverse during safe rollback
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

    const csvLines = [
      "Booked;Payee;Title;Amount;Currency;SourceId",
      "2026-01-10;Sklep Jan;Zakupy;-60.00;PLN;src-var-1",
      "2026-02-10;Sklep Feb;Zakupy;-60.00;PLN;src-var-2",
      "2026-03-10;Sklep Mar;Zakupy;-60.00;PLN;src-var-3",
      "2026-03-20;Ubezpieczyciel X;Przedplata OC;-123.00;PLN;src-prepaid-oc",
      "2026-03-22;Kawiarnia;Kawa;-15.00;PLN;src-safe-coffee",
    ].join("\n");

    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: mutatingHeaders(owner, wsId),
      payload: {
        accountId: sharedAccId,
        format: "csv",
        fileBase64: Buffer.from(csvLines, "utf8").toString("base64"),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(previewRes.statusCode, previewRes.body).toBe(200);
    const previewBody = previewRes.json() as {
      status: string;
      batch: { id: string; revision: string; inputHash: string };
    };
    expect(previewBody.status).toBe("ready");
    const batchId = previewBody.batch.id;

    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${batchId}/commit`,
      headers: mutatingHeaders(owner, wsId, `imp-comm-${crypto.randomUUID()}`),
      payload: {
        revision: previewBody.batch.revision,
        inputHash: previewBody.batch.inputHash,
      },
    });
    expect(commitRes.statusCode, commitRes.body).toBe(200);

    const txRowsRes = await adminPool.query<{
      id: string;
      source_id: string;
    }>(
      `SELECT id, source_id FROM public.transactions
       WHERE account_id = $1::uuid AND source_id IN ('src-prepaid-oc', 'src-safe-coffee')`,
      [sharedAccId],
    );
    const prepaidTxId = txRowsRes.rows.find(
      (r) => r.source_id === "src-prepaid-oc",
    )!.id;
    const safeCoffeeTxId = txRowsRes.rows.find(
      (r) => r.source_id === "src-safe-coffee",
    )!.id;

    // 9. Match the prepaid transaction to the shared OC occurrence via POST /api/v1/forecast/occurrences/:id/match
    const matchRes = await app.inject({
      method: "POST",
      url: `/api/v1/forecast/occurrences/${sharedOcc.id}/match`,
      headers: mutatingHeaders(owner, wsId, `match-${crypto.randomUUID()}`),
      payload: {
        transactionId: prepaidTxId,
        revision: sharedOcc.revision,
      },
    });
    expect(matchRes.statusCode, matchRes.body).toBe(200);
    const matchedOcc = (
      matchRes.json() as {
        occurrence: { id: string; state: string; transactionId: string; revision: string };
      }
    ).occurrence;
    expect(matchedOcc.state).toBe("paid");
    expect(matchedOcc.transactionId).toBe(prepaidTxId);
    expect(matchedOcc.revision).toBe("2");

    // 10. Forecast after matching:
    //     - Opening on 2026-04-01 = 200000 - 18000 (var) - 12300 (prepaid OC) - 1500 (coffee) = 168200
    //     - Variable baseline MUST exclude prepaidTxId (-12300)!
    //       Remaining trailing variable expenses: -6000 (Jan) - 6000 (Feb) - 6000 (Mar) - 1500 (Mar coffee) = 19500 / 3 = 6500/mo!
    //       (If prepaid -12300 had NOT been excluded, it would have been (19500 + 12300)/3 = 10600/mo!)
    //     - Month 2 future cashflows MUST exclude the paid OC (-12300), keeping ONLY independent NNW (-12300)!
    const postMatchForecast = await app.inject({
      method: "GET",
      url: "/api/v1/forecast?months=3&view=ours&asOf=2026-04-01",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(postMatchForecast.statusCode, postMatchForecast.body).toBe(200);
    const pmfBody = postMatchForecast.json() as {
      openingBalanceMinor: string;
      base: string[];
      historyBasis: {
        kind: string;
        monthlyVariableExpenseMinor: string | null;
        excludedRecurringCount: number;
      };
      occurrences: Array<{ key: string; state: string; transactionId: string | null }>;
    };
    expect(pmfBody.openingBalanceMinor).toBe("168200");
    expect(pmfBody.historyBasis.kind).toBe("full_3_months");
    expect(pmfBody.historyBasis.monthlyVariableExpenseMinor).toBe("6500");
    expect(pmfBody.historyBasis.excludedRecurringCount).toBeGreaterThanOrEqual(1);
    const matchedInForecast = pmfBody.occurrences.find(
      (o) => o.key === "policy:auto-oc-2026:1",
    );
    expect(matchedInForecast).toBeDefined();
    expect(matchedInForecast!.state).toBe("paid");
    expect(matchedInForecast!.transactionId).toBe(prepaidTxId);

    // Expected 3M base after match:
    // M1: 168200 + 100000 - 4000 - 10000 - 6500 = 247700
    // M2: 247700 + 100000 - 4000 - 10000 - 12300 (NNW only!) - 6500 = 314900
    // M3: 314900 + 100000 - 4000 - 10000 - 6500 = 394400
    expect(pmfBody.base).toEqual(["247700", "314900", "394400"]);

    // 11. Rollback blocker protection (M3v2-08) — prepaidTxId is protected!
    const directBlockers = await withScope(
      hh.ctx,
      (tx) => blockers(tx, [prepaidTxId, safeCoffeeTxId]),
      { pool: appPool },
    );
    expect(directBlockers.get(prepaidTxId)).toContain("LINKED_FLOW_OCCURRENCE");
    expect(directBlockers.get(safeCoffeeTxId)).toEqual([]);

    const planRbRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${batchId}/rollback`,
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(planRbRes.statusCode, planRbRes.body).toBe(200);
    const planRb = planRbRes.json() as {
      digest: string;
      canFullRollback: boolean;
      blocked: Array<{ id: string; reason: string; reasons: string[] }>;
    };
    expect(planRb.canFullRollback).toBe(false);
    const blockedPrepaid = planRb.blocked.find((b) => b.id === prepaidTxId);
    expect(blockedPrepaid).toBeDefined();
    expect(blockedPrepaid!.reasons).toContain("LINKED_FLOW_OCCURRENCE");

    // Full rollback MUST be refused (409) so prepaidTxId cannot be voided!
    const fullRbRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${batchId}/rollback`,
      headers: mutatingHeaders(owner, wsId, `rb-full-${crypto.randomUUID()}`),
      payload: { mode: "full", digest: planRb.digest },
    });
    expect(fullRbRes.statusCode, fullRbRes.body).toBe(409);

    // 12. Disable subscriptions_cards -> forecast REFUSED (403 MODULE_DISABLED), stored rows preserved, rollback blockers STILL active!
    const disableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(owner, wsId, `dis-${crypto.randomUUID()}`),
      payload: { enabledModules: ["investments_net_worth", "household"] },
    });
    expect(disableRes.statusCode).toBe(200);

    const disabledForecastRes = await app.inject({
      method: "GET",
      url: "/api/v1/forecast?months=3&view=ours&asOf=2026-04-01",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(disabledForecastRes.statusCode).toBe(403);
    expect((disabledForecastRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    const disabledSimRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/simulate",
      headers: mutatingHeaders(owner, wsId),
      payload: { months: 3, view: "ours", asOf: "2026-04-01", scenario: [] },
    });
    expect(disabledSimRes.statusCode).toBe(403);
    expect((disabledSimRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    const disabledMatchRes = await app.inject({
      method: "POST",
      url: `/api/v1/forecast/occurrences/${sharedOcc.id}/match`,
      headers: mutatingHeaders(owner, wsId, `dmatch-${crypto.randomUUID()}`),
      payload: { transactionId: prepaidTxId },
    });
    expect(disabledMatchRes.statusCode).toBe(403);
    expect((disabledMatchRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    // Stored occurrences and scheduled flows remain preserved and readable!
    const listOccDisabledRes = await app.inject({
      method: "GET",
      url: "/api/v1/forecast/occurrences?view=ours",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(listOccDisabledRes.statusCode).toBe(200);
    const listOccDisabled = listOccDisabledRes.json() as {
      moduleEnabled: boolean;
      occurrences: Array<{ id: string; state: string }>;
    };
    expect(listOccDisabled.moduleEnabled).toBe(false);
    expect(listOccDisabled.occurrences).toHaveLength(1);
    expect(listOccDisabled.occurrences[0]!.id).toBe(sharedOcc.id);
    expect(listOccDisabled.occurrences[0]!.state).toBe("paid");

    // Rollback blockers STILL protect prepaidTxId even while subscriptions_cards is disabled!
    const blockersWhileDisabled = await withScope(
      hh.ctx,
      (tx) => blockers(tx, [prepaidTxId]),
      { pool: appPool },
    );
    expect(blockersWhileDisabled.get(prepaidTxId)).toContain(
      "LINKED_FLOW_OCCURRENCE",
    );

    // 13. Re-enable subscriptions_cards and verify authorization & validation guards on match
    const reenableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(owner, wsId, `reen-${crypto.randomUUID()}`),
      payload: {
        enabledModules: [
          "subscriptions_cards",
          "investments_net_worth",
          "household",
        ],
      },
    });
    expect(reenableRes.statusCode).toBe(200);

    // Create an occurrence for the loan installment so we can test rejection paths on match
    const loanOccRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `locc-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: `loan:${loanId}:2026-04-10`,
        dueOn: "2026-04-10",
        amountMinor: "-10000",
        currency: "PLN",
        loanId,
      },
    });
    expect(loanOccRes.statusCode).toBe(201);
    const loanOccId = (loanOccRes.json() as { occurrence: { id: string } })
      .occurrence.id;

    // 13a. Reject balance_adjustment tx (422)
    const adjPrevRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${sharedAccId}/adjustments/preview`,
      headers: mutatingHeaders(owner, wsId),
      payload: {
        day: "2026-03-28",
        deltaMinor: "-10000",
        currency: "PLN",
        reason: "Balance reconciliation test",
      },
    });
    expect(adjPrevRes.statusCode, adjPrevRes.body).toBe(200);
    const accRev = (
      adjPrevRes.json() as { preview: { accountRevision: string } }
    ).preview.accountRevision;

    const adjRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${sharedAccId}/adjustments`,
      headers: mutatingHeaders(owner, wsId, `adj-${crypto.randomUUID()}`),
      payload: {
        revision: accRev,
        day: "2026-03-28",
        deltaMinor: "-10000",
        currency: "PLN",
        reason: "Balance reconciliation test",
        confirm: true,
      },
    });
    expect(adjRes.statusCode, adjRes.body).toBe(201);
    const adjTxId = (adjRes.json() as { transaction: { id: string } })
      .transaction.id;

    const matchAdjRes = await app.inject({
      method: "POST",
      url: `/api/v1/forecast/occurrences/${loanOccId}/match`,
      headers: mutatingHeaders(owner, wsId, `madj-${crypto.randomUUID()}`),
      payload: { transactionId: adjTxId },
    });
    expect(matchAdjRes.statusCode).toBe(422);

    // 13b. Reject voided tx (422)
    const voidableRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: mutatingHeaders(owner, wsId, `vtx-${crypto.randomUUID()}`),
      payload: {
        accountId: sharedAccId,
        bookedOn: "2026-03-29",
        amountMinor: "-10000",
        payee: "Bank Loan",
        title: "Voided loan payment",
      },
    });
    expect(voidableRes.statusCode).toBe(201);
    const voidedTxId = (voidableRes.json() as { transaction: { id: string } })
      .transaction.id;
    const doVoid = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${voidedTxId}/void`,
      headers: mutatingHeaders(owner, wsId, `void-${crypto.randomUUID()}`),
      payload: { revision: "1" },
    });
    expect(doVoid.statusCode).toBe(200);

    const matchVoidRes = await app.inject({
      method: "POST",
      url: `/api/v1/forecast/occurrences/${loanOccId}/match`,
      headers: mutatingHeaders(owner, wsId, `mvoid-${crypto.randomUUID()}`),
      payload: { transactionId: voidedTxId },
    });
    expect(matchVoidRes.statusCode).toBe(422);

    // 13c. Reject same-workspace cross-scope tx (422 SCOPE_MISMATCH)
    const privTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: mutatingHeaders(owner, wsId, `ptx-${crypto.randomUUID()}`),
      payload: {
        accountId: ownerPrivAccId,
        bookedOn: "2026-03-29",
        amountMinor: "-10000",
        payee: "Private Loan Payment",
        title: "Private tx",
      },
    });
    expect(privTxRes.statusCode).toBe(201);
    const privTxId = (privTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    const crossScopeMatch = await app.inject({
      method: "POST",
      url: `/api/v1/forecast/occurrences/${loanOccId}/match`,
      headers: mutatingHeaders(owner, wsId, `xscope-${crypto.randomUUID()}`),
      payload: { transactionId: privTxId },
    });
    expect(crossScopeMatch.statusCode).toBe(422);
    expect((crossScopeMatch.json() as { code: string }).code).toBe(
      "SCOPE_MISMATCH",
    );

    // 13d. Viewer cannot create or match occurrences (403)
    const viewerMatch = await app.inject({
      method: "POST",
      url: `/api/v1/forecast/occurrences/${loanOccId}/match`,
      headers: mutatingHeaders(viewer, wsId, `vmatch-${crypto.randomUUID()}`),
      payload: { transactionId: safeCoffeeTxId },
    });
    expect(viewerMatch.statusCode).toBe(403);

    // 13e. Outsider in another workspace gets 404 on foreign occurrence!
    const outsiderPrefs = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: outsider.cookie },
    });
    const outsiderWsId = (outsiderPrefs.json() as { workspaceId: string })
      .workspaceId;
    await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(
        outsider,
        outsiderWsId,
        `omod-${crypto.randomUUID()}`,
      ),
      payload: { enabledModules: ["subscriptions_cards"] },
    });
    const foreignMatch = await app.inject({
      method: "POST",
      url: `/api/v1/forecast/occurrences/${loanOccId}/match`,
      headers: mutatingHeaders(
        outsider,
        outsiderWsId,
        `fmatch-${crypto.randomUUID()}`,
      ),
      payload: { transactionId: safeCoffeeTxId },
    });
    expect(foreignMatch.statusCode).toBe(404);

    // 14. Export & Restore round-trip preserves flow_occurrences cleanly!
    const reauthOwner = await app.inject({
      method: "POST",
      url: "/api/security/reauthenticate",
      headers: mutatingHeaders(owner, wsId),
      payload: { password: owner.password },
    });
    expect(reauthOwner.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(reauthOwner.headers["set-cookie"])) {
      owner.jar.set(k, v);
    }
    const freshOwnerCookie = toCookieHeader(owner.jar);

    const exportRes = await app.inject({
      method: "GET",
      url: "/api/v1/export?view=all",
      headers: { cookie: freshOwnerCookie, "x-workspace-id": wsId },
    });
    expect(exportRes.statusCode, exportRes.body).toBe(200);
    const zipBuffer = exportRes.rawPayload;
    expect(zipBuffer.length).toBeGreaterThan(100);

    // Restore into a fresh household workspace owned by a new user
    const restorer = await signUp("Forecast Restorer");
    const targetHh = await createHouseholdWorkspace(
      restorer.userId,
      {
        name: "Restored Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const targetWsId = targetHh.workspace.id;
    const reauthRestorer = await app.inject({
      method: "POST",
      url: "/api/security/reauthenticate",
      headers: mutatingHeaders(restorer, targetWsId),
      payload: { password: restorer.password },
    });
    expect(reauthRestorer.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(
      reauthRestorer.headers["set-cookie"],
    )) {
      restorer.jar.set(k, v);
    }
    const freshRestorerCookie = toCookieHeader(restorer.jar);

    const boundary = `----TresoriumRestore${crypto.randomBytes(6).toString("hex")}`;
    const buildMultipart = (fields: Record<string, string>, fileBuf: Buffer) => {
      const parts: Buffer[] = [];
      for (const [k, v] of Object.entries(fields)) {
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
          ),
        );
      }
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="export.zip"\r\nContent-Type: application/zip\r\n\r\n`,
        ),
      );
      parts.push(fileBuf);
      parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
      return Buffer.concat(parts);
    };

    const previewRestoreRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/preview",
      headers: {
        origin,
        cookie: freshRestorerCookie,
        "x-csrf-token": restorer.csrfToken,
        "x-workspace-id": targetWsId,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: buildMultipart(
        { includePrivate: "true", includeShared: "true" },
        zipBuffer,
      ),
    });
    expect(previewRestoreRes.statusCode, previewRestoreRes.body).toBe(200);
    const restorePlan = previewRestoreRes.json() as {
      digest: string;
      counts: Record<string, number>;
    };
    expect(restorePlan.counts.flow_occurrences).toBe(2);

    const commitRestoreRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/commit",
      headers: {
        origin,
        cookie: freshRestorerCookie,
        "x-csrf-token": restorer.csrfToken,
        "x-workspace-id": targetWsId,
        "idempotency-key": `restore-${crypto.randomUUID()}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: buildMultipart(
        {
          includePrivate: "true",
          includeShared: "true",
          digest: restorePlan.digest,
        },
        zipBuffer,
      ),
    });
    expect(commitRestoreRes.statusCode, commitRestoreRes.body).toBe(200);

    // Verify restored flow_occurrences exist and deduplication + paid exclusion still work!
    const restoredOccList = await app.inject({
      method: "GET",
      url: "/api/v1/forecast/occurrences?view=ours",
      headers: { cookie: freshRestorerCookie, "x-workspace-id": targetWsId },
    });
    expect(restoredOccList.statusCode).toBe(200);
    const restoredOccs = (
      restoredOccList.json() as {
        occurrences: Array<{
          occurrenceKey: string;
          state: string;
          transactionId: string | null;
          scheduledFlowId: string | null;
          subscriptionId: string | null;
        }>;
      }
    ).occurrences;
    const restoredOc = restoredOccs.find(
      (o) => o.occurrenceKey === "policy:auto-oc-2026:1",
    );
    expect(restoredOc).toBeDefined();
    expect(restoredOc!.state).toBe("paid");
    expect(restoredOc!.transactionId).not.toBeNull();
    expect(restoredOc!.scheduledFlowId).not.toBeNull();
    expect(restoredOc!.subscriptionId).not.toBeNull();

    const restoredForecast = await app.inject({
      method: "GET",
      url: "/api/v1/forecast?months=3&view=ours&asOf=2026-04-01",
      headers: { cookie: freshRestorerCookie, "x-workspace-id": targetWsId },
    });
    expect(restoredForecast.statusCode, restoredForecast.body).toBe(200);
    const restoredFcBody = restoredForecast.json() as {
      occurrences: Array<{ key: string; state: string }>;
      historyBasis: { monthlyVariableExpenseMinor: string | null };
    };
    expect(
      restoredFcBody.occurrences.filter(
        (o) => o.key === "policy:auto-oc-2026:1",
      ),
    ).toHaveLength(1);
    expect(
      restoredFcBody.occurrences.find((o) => o.key === "policy:auto-oc-2026:1")!
        .state,
    ).toBe("paid");
    expect(restoredFcBody.historyBasis.monthlyVariableExpenseMinor).toBe(
      "6500",
    );
  }, 90_000);

  it("UI match controller filters candidates by scope under view=all, syncs persisted id/revision before /match so retry after 422 never hits 409, and recovers cleanly from 409 DUPLICATE_OCCURRENCE", async () => {
    const owner = await signUp("MatchRetry Owner");
    const hh = await createHouseholdWorkspace(
      owner.userId,
      {
        name: "MatchRetry Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = hh.workspace.id;

    const enableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(owner, wsId, `en-mr-${crypto.randomUUID()}`),
      payload: {
        enabledModules: ["subscriptions_cards", "household"],
      },
    });
    expect(enableRes.statusCode).toBe(200);

    const sharedAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: mutatingHeaders(owner, wsId, `acc-s-${crypto.randomUUID()}`),
      payload: {
        name: "Shared Checking",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "300000",
        openingBalanceOn: "2026-04-01",
        openingState: "known",
        visibility: "shared",
      },
    });
    expect(sharedAccRes.statusCode).toBe(201);
    const sharedAcc = (
      sharedAccRes.json() as {
        account: { id: string; scopeId: string; revision: string };
      }
    ).account;

    const privAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: mutatingHeaders(owner, wsId, `acc-p-${crypto.randomUUID()}`),
      payload: {
        name: "Private Checking",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-04-01",
        openingState: "known",
        visibility: "private",
      },
    });
    expect(privAccRes.statusCode).toBe(201);
    const privAcc = (
      privAccRes.json() as { account: { id: string; scopeId: string } }
    ).account;

    // Two projected shared scheduled flows on 2026-04-15 and 2026-05-15 (id: null in forecast)
    const sf1Res = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `sf1-${crypto.randomUUID()}`),
      payload: {
        label: "Shared Insurance Q2",
        kind: "expense",
        amountMinor: "12300",
        currency: "PLN",
        cadence: "once",
        startOn: "2026-04-15",
        accountId: sharedAcc.id,
      },
    });
    expect(sf1Res.statusCode).toBe(201);
    const sf1Id = (sf1Res.json() as { scheduledFlow: { id: string } })
      .scheduledFlow.id;

    const sf2Res = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `sf2-${crypto.randomUUID()}`),
      payload: {
        label: "Shared Maintenance Q2",
        kind: "expense",
        amountMinor: "9500",
        currency: "PLN",
        cadence: "once",
        startOn: "2026-05-15",
        accountId: sharedAcc.id,
      },
    });
    expect(sf2Res.statusCode).toBe(201);
    const sf2Id = (sf2Res.json() as { scheduledFlow: { id: string } })
      .scheduledFlow.id;

    // Transactions across BOTH scopes + balance adjustment + inflow
    const sharedTx1Res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: mutatingHeaders(owner, wsId, `tx-s1-${crypto.randomUUID()}`),
      payload: {
        accountId: sharedAcc.id,
        bookedOn: "2026-04-02",
        amountMinor: "-12300",
        payee: "Insurer Shared",
        title: "Shared Insurance Payment",
      },
    });
    expect(sharedTx1Res.statusCode).toBe(201);
    const sharedTx1Id = (sharedTx1Res.json() as { transaction: { id: string } })
      .transaction.id;

    const sharedTx2Res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: mutatingHeaders(owner, wsId, `tx-s2-${crypto.randomUUID()}`),
      payload: {
        accountId: sharedAcc.id,
        bookedOn: "2026-04-03",
        amountMinor: "-9500",
        payee: "Maintenance Shared",
        title: "Shared Maintenance Payment",
      },
    });
    expect(sharedTx2Res.statusCode).toBe(201);
    const sharedTx2Id = (sharedTx2Res.json() as { transaction: { id: string } })
      .transaction.id;

    const sharedInflowRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: mutatingHeaders(owner, wsId, `tx-in-${crypto.randomUUID()}`),
      payload: {
        accountId: sharedAcc.id,
        bookedOn: "2026-04-02",
        amountMinor: "50000",
        payee: "Employer",
        title: "Bonus",
      },
    });
    expect(sharedInflowRes.statusCode).toBe(201);

    const privTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: mutatingHeaders(owner, wsId, `tx-p1-${crypto.randomUUID()}`),
      payload: {
        accountId: privAcc.id,
        bookedOn: "2026-04-02",
        amountMinor: "-12300",
        payee: "Private Payee",
        title: "Private Outflow",
      },
    });
    expect(privTxRes.statusCode).toBe(201);
    const privTxId = (privTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    const adjRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${sharedAcc.id}/adjustments`,
      headers: mutatingHeaders(owner, wsId, `adj-mr-${crypto.randomUUID()}`),
      payload: {
        revision: sharedAcc.revision,
        day: "2026-04-02",
        deltaMinor: "-12300",
        currency: "PLN",
        reason: "Reconciliation delta",
        confirm: true,
      },
    });
    expect(adjRes.statusCode, adjRes.body).toBe(201);

    // 1. Fetch forecast under view="all" and verify projected occurrences carry scopeId
    const fcRes = await app.inject({
      method: "GET",
      url: "/api/v1/forecast?months=3&view=all&asOf=2026-04-01",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(fcRes.statusCode, fcRes.body).toBe(200);
    let forecastOccurrences = (
      fcRes.json() as {
        occurrences: Array<{
          id: string | null;
          scopeId: string;
          source: string;
          sourceId: string;
          key: string;
          due: string;
          amount: { minor: string; currency: string };
          scheduledFlowId: string | null;
          subscriptionId: string | null;
          loanId: string | null;
          revision: string | null;
        }>;
      }
    ).occurrences;

    const proj1 = forecastOccurrences.find((o) => o.scheduledFlowId === sf1Id)!;
    const proj2 = forecastOccurrences.find((o) => o.scheduledFlowId === sf2Id)!;
    expect(proj1).toBeDefined();
    expect(proj1.id).toBeNull();
    expect(proj1.scopeId).toBe(sharedAcc.scopeId);
    expect(proj2).toBeDefined();
    expect(proj2.id).toBeNull();
    expect(proj2.scopeId).toBe(sharedAcc.scopeId);

    // 2. Fetch transactions under view="all" and verify filterMatchCandidateTransactions filters strictly by scopeId
    const txListRes = await app.inject({
      method: "GET",
      url: "/api/v1/transactions?view=all&limit=100",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(txListRes.statusCode).toBe(200);
    const allTxs = (
      txListRes.json() as {
        transactions: Array<{
          id: string;
          scopeId: string;
          amountMinor: string;
          status: "posted" | "voided";
          postingKind?: "ordinary" | "balance_adjustment";
        }>;
      }
    ).transactions;
    expect(allTxs.some((t) => t.id === privTxId)).toBe(true);
    const eligibleForShared = filterMatchCandidateTransactions(allTxs, proj1);
    expect(eligibleForShared.map((t) => t.id).sort()).toEqual(
      [sharedTx1Id, sharedTx2Id].sort(),
    );
    expect(eligibleForShared.some((t) => t.id === privTxId)).toBe(false);

    // Live Fastify fetcher adapter recording every HTTP call
    const requestLog: Array<{ method: string; url: string; status: number }> =
      [];
    const liveFetcher: MatchFetcher = async (input, init) => {
      const method = (init?.method ?? "GET").toUpperCase() as
        | "GET"
        | "POST"
        | "PATCH"
        | "PUT"
        | "DELETE";
      const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
      const res = await app.inject({
        method,
        url: input,
        headers: {
          origin,
          cookie: owner.cookie,
          "x-workspace-id": wsId,
          ...rawHeaders,
        },
        ...(init?.body !== undefined
          ? { payload: JSON.parse(String(init.body)) }
          : {}),
      });
      requestLog.push({ method, url: input, status: res.statusCode });
      return {
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        json: async () => res.json(),
      };
    };

    // 3. Simulate matching projected occurrence #1 against wrong-scope privTxId -> 201 create, 422 SCOPE_MISMATCH on match,
    //    AND immediate onOccurrencePersisted update so retrying with sharedTx1Id skips POST /forecast/occurrences and succeeds!
    let dialogOccurrence = proj1;
    const firstAttempt = await executeOccurrenceMatch({
      occurrence: dialogOccurrence,
      transactionId: privTxId,
      view: "all",
      csrfToken: owner.csrfToken,
      createIdempotencyKey: (p) => `${p}-${crypto.randomUUID()}`,
      fetcher: liveFetcher,
      onOccurrencePersisted: (persisted) => {
        dialogOccurrence = {
          ...dialogOccurrence,
          id: persisted.id,
          revision: persisted.revision,
        };
        forecastOccurrences = applyPersistedOccurrenceToList(
          forecastOccurrences,
          proj1,
          persisted,
        );
      },
    });
    expect(firstAttempt.ok).toBe(false);
    if (!firstAttempt.ok) {
      expect(firstAttempt.status).toBe(422);
      expect(firstAttempt.errorCode).toBe("SCOPE_MISMATCH");
      expect(firstAttempt.persistedOccurrence).not.toBeNull();
    }
    // Dialog state AND forecast list MUST already have the persisted id & revision!
    expect(dialogOccurrence.id).not.toBeNull();
    expect(dialogOccurrence.revision).toBe("1");
    expect(
      forecastOccurrences.find((o) => o.scheduledFlowId === sf1Id)!.id,
    ).toBe(dialogOccurrence.id);

    const createCallsBeforeRetry = requestLog.filter(
      (r) => r.method === "POST" && r.url === "/api/v1/forecast/occurrences",
    ).length;
    expect(createCallsBeforeRetry).toBe(1);

    // Retry with valid same-scope sharedTx1Id -> MUST NOT re-POST /forecast/occurrences, MUST succeed 200!
    const retryAttempt = await executeOccurrenceMatch({
      occurrence: dialogOccurrence,
      transactionId: sharedTx1Id,
      view: "all",
      csrfToken: owner.csrfToken,
      createIdempotencyKey: (p) => `${p}-${crypto.randomUUID()}`,
      fetcher: liveFetcher,
      onOccurrencePersisted: (persisted) => {
        dialogOccurrence = {
          ...dialogOccurrence,
          id: persisted.id,
          revision: persisted.revision,
        };
      },
    });
    expect(retryAttempt.ok).toBe(true);
    const createCallsAfterRetry = requestLog.filter(
      (r) => r.method === "POST" && r.url === "/api/v1/forecast/occurrences",
    ).length;
    expect(createCallsAfterRetry).toBe(1); // Zero duplicate POSTs!

    // 4. Simulate 409 DUPLICATE_OCCURRENCE recovery: another tab pre-persists proj2 while dialog still has id: null
    const prePersistRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `pre2-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: proj2.key,
        dueOn: proj2.due,
        amountMinor: proj2.amount.minor,
        currency: proj2.amount.currency,
        scheduledFlowId: sf2Id,
      },
    });
    expect(prePersistRes.statusCode).toBe(201);
    const prePersistedId = (
      prePersistRes.json() as { occurrence: { id: string } }
    ).occurrence.id;

    let staleDialogOcc = proj2; // still id: null!
    const recoverAttempt = await executeOccurrenceMatch({
      occurrence: staleDialogOcc,
      transactionId: sharedTx2Id,
      view: "all",
      csrfToken: owner.csrfToken,
      createIdempotencyKey: (p) => `${p}-${crypto.randomUUID()}`,
      fetcher: liveFetcher,
      onOccurrencePersisted: (persisted) => {
        staleDialogOcc = {
          ...staleDialogOcc,
          id: persisted.id,
          revision: persisted.revision,
        };
      },
    });
    expect(recoverAttempt.ok).toBe(true);
    expect(staleDialogOcc.id).toBe(prePersistedId);
    expect(
      requestLog.some(
        (r) =>
          r.method === "POST" &&
          r.url === "/api/v1/forecast/occurrences" &&
          r.status === 409,
      ),
    ).toBe(true);
  }, 60_000);

  it("stops draining forecast for persisted planned occurrences when linked scheduled_flow, subscription, loan, or both multi-source parents become inactive, while preserving paid occurrences", async () => {
    const owner = await signUp("InactiveSources Owner");
    const hh = await createHouseholdWorkspace(
      owner.userId,
      {
        name: "InactiveSources Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = hh.workspace.id;

    const enableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(owner, wsId, `en-is-${crypto.randomUUID()}`),
      payload: {
        enabledModules: [
          "subscriptions_cards",
          "investments_net_worth",
          "household",
        ],
      },
    });
    expect(enableRes.statusCode).toBe(200);

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: mutatingHeaders(owner, wsId, `acc-is-${crypto.randomUUID()}`),
      payload: {
        name: "Main Checking",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "500000",
        openingBalanceOn: "2026-04-01",
        openingState: "known",
        visibility: "shared",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accId = (accRes.json() as { account: { id: string } }).account.id;

    const pmRes = await app.inject({
      method: "POST",
      url: "/api/v1/payment-methods",
      headers: mutatingHeaders(owner, wsId, `pm-is-${crypto.randomUUID()}`),
      payload: {
        accountId: accId,
        label: "Debit Card",
        kind: "virtual",
        last4: "4242",
      },
    });
    expect(pmRes.statusCode).toBe(201);
    const pmId = (pmRes.json() as { paymentMethod: { id: string } })
      .paymentMethod.id;

    const postTx = async (amountMinor: string, label: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: mutatingHeaders(owner, wsId, `tx-${crypto.randomUUID()}`),
        payload: {
          accountId: accId,
          bookedOn: "2026-04-01",
          amountMinor,
          payee: label,
          title: label,
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return (res.json() as { transaction: { id: string } }).transaction.id;
    };

    const getForecast1M = async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/forecast?months=3&view=ours&asOf=2026-04-01",
        headers: { cookie: owner.cookie, "x-workspace-id": wsId },
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as {
        openingBalanceMinor: string;
        base: string[];
        occurrences: Array<{
          id: string | null;
          key: string;
          due: string;
          state: string;
          transactionId: string | null;
        }>;
      };
    };

    const getPersistedOccurrences = async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/forecast/occurrences?view=ours",
        headers: { cookie: owner.cookie, "x-workspace-id": wsId },
      });
      expect(res.statusCode).toBe(200);
      return (
        res.json() as {
          occurrences: Array<{
            id: string;
            occurrenceKey: string;
            state: string;
            transactionId: string | null;
          }>;
        }
      ).occurrences;
    };

    // -------------------------------------------------------------------------
    // A. Pausing a scheduled_flow stops its persisted planned occurrence from
    //    draining forecast (and unpausing restores it), while paid stays intact
    // -------------------------------------------------------------------------
    const sfPauseRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `sfp-${crypto.randomUUID()}`),
      payload: {
        label: "Pauseable Flow",
        kind: "expense",
        amountMinor: "10000",
        currency: "PLN",
        cadence: "once",
        startOn: "2026-04-15",
        accountId: accId,
      },
    });
    expect(sfPauseRes.statusCode).toBe(201);
    const sfPause = (
      sfPauseRes.json() as { scheduledFlow: { id: string; revision: string } }
    ).scheduledFlow;

    const occSfPlanRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `osfp-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: "sf:pauseable:1",
        dueOn: "2026-04-15",
        amountMinor: "-10000",
        currency: "PLN",
        scheduledFlowId: sfPause.id,
      },
    });
    expect(occSfPlanRes.statusCode).toBe(201);

    const sfPaidTxId = await postTx("-7000", "Paid Flow Tx");
    const occSfPaidRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `osfpaid-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: "sf:pauseable:paid",
        dueOn: "2026-04-18",
        amountMinor: "-7000",
        currency: "PLN",
        scheduledFlowId: sfPause.id,
      },
    });
    expect(occSfPaidRes.statusCode).toBe(201);
    const occSfPaidId = (
      occSfPaidRes.json() as { occurrence: { id: string } }
    ).occurrence.id;
    const matchSfPaidRes = await app.inject({
      method: "POST",
      url: `/api/v1/forecast/occurrences/${occSfPaidId}/match`,
      headers: mutatingHeaders(owner, wsId, `msfpaid-${crypto.randomUUID()}`),
      payload: { transactionId: sfPaidTxId },
    });
    expect(matchSfPaidRes.statusCode).toBe(200);

    // Active: opening = 500000 - 7000 = 493000; month 1 deducts -10000 -> 483000
    const fcBeforeSfPause = await getForecast1M();
    expect(fcBeforeSfPause.openingBalanceMinor).toBe("493000");
    expect(fcBeforeSfPause.base[0]).toBe("483000");

    // Pause sfPause -> persisted planned occurrence MUST stop draining forecast!
    const pauseSfRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-flows/${sfPause.id}`,
      headers: mutatingHeaders(owner, wsId, `psf-${crypto.randomUUID()}`),
      payload: { status: "paused", revision: sfPause.revision },
    });
    expect(pauseSfRes.statusCode, pauseSfRes.body).toBe(200);
    const sfPauseRev2 = (
      pauseSfRes.json() as { scheduledFlow: { revision: string } }
    ).scheduledFlow.revision;

    const fcAfterSfPause = await getForecast1M();
    expect(fcAfterSfPause.base[0]).toBe("493000");
    expect(
      fcAfterSfPause.occurrences.find((o) => o.key === "sf:pauseable:1"),
    ).toBeUndefined();
    const paidSfAfterPause = fcAfterSfPause.occurrences.find(
      (o) => o.key === "sf:pauseable:paid",
    );
    expect(paidSfAfterPause).toBeDefined();
    expect(paidSfAfterPause!.state).toBe("paid");
    expect(paidSfAfterPause!.transactionId).toBe(sfPaidTxId);

    // Resume sfPause -> persisted planned occurrence resumes cleanly!
    const resumeSfRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-flows/${sfPause.id}`,
      headers: mutatingHeaders(owner, wsId, `rsf-${crypto.randomUUID()}`),
      payload: { status: "active", revision: sfPauseRev2 },
    });
    expect(resumeSfRes.statusCode).toBe(200);
    const sfPauseRev3 = (
      resumeSfRes.json() as { scheduledFlow: { revision: string } }
    ).scheduledFlow.revision;
    expect((await getForecast1M()).base[0]).toBe("483000");

    // Pause sfPause again so remaining sub-tests start from clean baseline (493000)
    await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-flows/${sfPause.id}`,
      headers: mutatingHeaders(owner, wsId, `psf2-${crypto.randomUUID()}`),
      payload: { status: "paused", revision: sfPauseRev3 },
    });
    expect((await getForecast1M()).base[0]).toBe("493000");

    // -------------------------------------------------------------------------
    // B. PATCH /api/v1/subscriptions/:id with status: 'paused' and 'cancelled'
    // -------------------------------------------------------------------------
    const subPatchRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: mutatingHeaders(owner, wsId, `subp-${crypto.randomUUID()}`),
      payload: {
        paymentMethodId: pmId,
        payee: "Cloud Vendor",
        label: "Cloud Storage",
        amountMinor: "8000",
        currency: "PLN",
        cadence: "yearly",
        anchorDay: 20,
        anchorMonth: 4,
        nextDueOn: "2026-04-20",
      },
    });
    expect(subPatchRes.statusCode, subPatchRes.body).toBe(201);
    const subPatch = (
      subPatchRes.json() as { subscription: { id: string; revision: string } }
    ).subscription;

    const occSubPlanRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `osubp-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: "sub:cloud:2026-04-20",
        dueOn: "2026-04-20",
        amountMinor: "-8000",
        currency: "PLN",
        subscriptionId: subPatch.id,
      },
    });
    expect(occSubPlanRes.statusCode).toBe(201);
    const occSubPlanId = (
      occSubPlanRes.json() as { occurrence: { id: string } }
    ).occurrence.id;

    const subPaidTxId = await postTx("-8000", "Cloud Paid");
    const occSubPaidRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `osubpaid-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: "sub:cloud:paid",
        dueOn: "2026-05-20",
        amountMinor: "-8000",
        currency: "PLN",
        subscriptionId: subPatch.id,
      },
    });
    expect(occSubPaidRes.statusCode).toBe(201);
    const occSubPaidId = (
      occSubPaidRes.json() as { occurrence: { id: string } }
    ).occurrence.id;
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/forecast/occurrences/${occSubPaidId}/match`,
          headers: mutatingHeaders(owner, wsId, `msubp-${crypto.randomUUID()}`),
          payload: { transactionId: subPaidTxId },
        })
      ).statusCode,
    ).toBe(200);

    // Opening = 493000 - 8000 = 485000; active sub deducts -8000 in M1 -> 477000
    expect((await getForecast1M()).base[0]).toBe("477000");

    // PATCH status = 'paused' -> planned occurrence stops draining (485000), DB row remains 'planned', paid intact
    const subPauseRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/subscriptions/${subPatch.id}`,
      headers: mutatingHeaders(owner, wsId, `spau-${crypto.randomUUID()}`),
      payload: { status: "paused", revision: subPatch.revision },
    });
    expect(subPauseRes.statusCode, subPauseRes.body).toBe(200);
    const subRev2 = (
      subPauseRes.json() as { subscription: { revision: string } }
    ).subscription.revision;

    const fcSubPaused = await getForecast1M();
    expect(fcSubPaused.base[0]).toBe("485000");
    expect(
      fcSubPaused.occurrences.find((o) => o.key === "sub:cloud:paid")!.state,
    ).toBe("paid");
    expect(
      (await getPersistedOccurrences()).find((o) => o.id === occSubPlanId)!
        .state,
    ).toBe("planned");

    // PATCH status = 'cancelled' -> mirrors cancelSubscription: single-source planned row becomes 'cancelled', paid stays 'paid'
    const subCancelPatchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/subscriptions/${subPatch.id}`,
      headers: mutatingHeaders(owner, wsId, `scan-${crypto.randomUUID()}`),
      payload: { status: "cancelled", revision: subRev2 },
    });
    expect(subCancelPatchRes.statusCode, subCancelPatchRes.body).toBe(200);

    const persistedAfterSubCancel = await getPersistedOccurrences();
    expect(
      persistedAfterSubCancel.find((o) => o.id === occSubPlanId)!.state,
    ).toBe("cancelled");
    expect(
      persistedAfterSubCancel.find((o) => o.id === occSubPaidId)!.state,
    ).toBe("paid");
    expect((await getForecast1M()).base[0]).toBe("485000");

    // -------------------------------------------------------------------------
    // C. Archiving and Closing Loans cancels single-source planned occurrences
    //    and stops draining forecast, while preserving paid occurrences
    // -------------------------------------------------------------------------
    const loanArchiveRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: mutatingHeaders(owner, wsId, `la-${crypto.randomUUID()}`),
      payload: {
        name: "Archivable Loan",
        lender: "Bank A",
        loanKind: "personal",
        currency: "PLN",
        principalMinor: "50000",
        currentBalanceMinor: "50000",
        annualRateBps: 0,
        termMonths: 5,
        remainingMonths: 5,
        prepaymentMode: "shorten",
        scheduledPaymentMinor: "10000",
        startedOn: "2026-01-10",
        visibility: "shared",
      },
    });
    expect(loanArchiveRes.statusCode, loanArchiveRes.body).toBe(201);
    const loanArchive = (
      loanArchiveRes.json() as { loan: { id: string; revision: string } }
    ).loan;

    const occLoanArchPlanRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `ola-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: `loan:${loanArchive.id}:2026-04-10`,
        dueOn: "2026-04-10",
        amountMinor: "-10000",
        currency: "PLN",
        loanId: loanArchive.id,
      },
    });
    expect(occLoanArchPlanRes.statusCode).toBe(201);
    const occLoanArchPlanId = (
      occLoanArchPlanRes.json() as { occurrence: { id: string } }
    ).occurrence.id;

    const loanArchPaidTxId = await postTx("-10000", "Loan Archive Paid");
    const occLoanArchPaidRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `olap-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: `loan:${loanArchive.id}:2026-05-10`,
        dueOn: "2026-05-10",
        amountMinor: "-10000",
        currency: "PLN",
        loanId: loanArchive.id,
      },
    });
    expect(occLoanArchPaidRes.statusCode).toBe(201);
    const occLoanArchPaidId = (
      occLoanArchPaidRes.json() as { occurrence: { id: string } }
    ).occurrence.id;
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/forecast/occurrences/${occLoanArchPaidId}/match`,
          headers: mutatingHeaders(owner, wsId, `mlap-${crypto.randomUUID()}`),
          payload: { transactionId: loanArchPaidTxId },
        })
      ).statusCode,
    ).toBe(200);

    // Opening = 485000 - 10000 = 475000; active loanArchive deducts -10000 in M1 -> 465000
    expect((await getForecast1M()).base[0]).toBe("465000");

    // Archive loan -> planned occurrence cancelled, stops draining (475000), paid intact!
    const doArchiveLoanRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/loans/${loanArchive.id}`,
      headers: mutatingHeaders(owner, wsId, `archl-${crypto.randomUUID()}`),
      payload: { archived: true },
    });
    expect(doArchiveLoanRes.statusCode, doArchiveLoanRes.body).toBe(200);

    const persistedAfterLoanArch = await getPersistedOccurrences();
    expect(
      persistedAfterLoanArch.find((o) => o.id === occLoanArchPlanId)!.state,
    ).toBe("cancelled");
    expect(
      persistedAfterLoanArch.find((o) => o.id === occLoanArchPaidId)!.state,
    ).toBe("paid");
    expect((await getForecast1M()).base[0]).toBe("475000");

    // Close a loan via final payoff installment
    const loanCloseRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: mutatingHeaders(owner, wsId, `lc-${crypto.randomUUID()}`),
      payload: {
        name: "Payoff Loan",
        lender: "Bank B",
        loanKind: "personal",
        currency: "PLN",
        principalMinor: "10000",
        currentBalanceMinor: "10000",
        annualRateBps: 0,
        termMonths: 1,
        remainingMonths: 1,
        prepaymentMode: "shorten",
        scheduledPaymentMinor: "10000",
        startedOn: "2026-03-10",
        visibility: "shared",
      },
    });
    expect(loanCloseRes.statusCode, loanCloseRes.body).toBe(201);
    const loanCloseId = (loanCloseRes.json() as { loan: { id: string } }).loan
      .id;

    const occLoanClosePlanRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `olc-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: `loan:${loanCloseId}:2026-04-10`,
        dueOn: "2026-04-10",
        amountMinor: "-10000",
        currency: "PLN",
        loanId: loanCloseId,
      },
    });
    expect(occLoanClosePlanRes.statusCode).toBe(201);
    const occLoanClosePlanId = (
      occLoanClosePlanRes.json() as { occurrence: { id: string } }
    ).occurrence.id;

    // Strictly later planned occurrence (beyond the final installment's nominal due date)
    // MUST be cancelled when the loan closes, while the matching final installment settles as 'paid'.
    const occLoanCloseFutureRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `olcf-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: `loan:${loanCloseId}:2026-05-10`,
        dueOn: "2026-05-10",
        amountMinor: "-10000",
        currency: "PLN",
        loanId: loanCloseId,
      },
    });
    expect(occLoanCloseFutureRes.statusCode).toBe(201);
    const occLoanCloseFutureId = (
      occLoanCloseFutureRes.json() as { occurrence: { id: string } }
    ).occurrence.id;

    const loanClosePaidTxId = await postTx("-10000", "Loan Close Prior Paid");
    const occLoanClosePaidRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `olcp-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: `loan:${loanCloseId}:paid-prev`,
        dueOn: "2026-04-05",
        amountMinor: "-10000",
        currency: "PLN",
        loanId: loanCloseId,
      },
    });
    expect(occLoanClosePaidRes.statusCode).toBe(201);
    const occLoanClosePaidId = (
      occLoanClosePaidRes.json() as { occurrence: { id: string } }
    ).occurrence.id;
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/forecast/occurrences/${occLoanClosePaidId}/match`,
          headers: mutatingHeaders(owner, wsId, `mlcp-${crypto.randomUUID()}`),
          payload: { transactionId: loanClosePaidTxId },
        })
      ).statusCode,
    ).toBe(200);

    // Opening = 475000 - 10000 = 465000; active loanClose deducts -10000 in M1 -> 455000
    expect((await getForecast1M()).base[0]).toBe("455000");

    // Record final installment paying balance to 0 -> loan closes, matching 2026-04-10 occurrence settles as 'paid',
    // strictly later future occurrence (2026-05-10) is 'cancelled', prior paid stays 'paid'
    const payoffRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${loanCloseId}/installments`,
      headers: mutatingHeaders(owner, wsId, `payoff-${crypto.randomUUID()}`),
      payload: {
        paidOn: "2026-04-02",
        paymentMinor: "10000",
      },
    });
    expect(payoffRes.statusCode, payoffRes.body).toBe(201);
    expect(
      (payoffRes.json() as { loan: { closedAt: string | null } }).loan.closedAt,
    ).not.toBeNull();

    const persistedAfterLoanClose = await getPersistedOccurrences();
    expect(
      persistedAfterLoanClose.find((o) => o.id === occLoanClosePlanId)!.state,
    ).toBe("paid");
    expect(
      persistedAfterLoanClose.find((o) => o.id === occLoanCloseFutureId)!.state,
    ).toBe("cancelled");
    expect(
      persistedAfterLoanClose.find((o) => o.id === occLoanClosePaidId)!.state,
    ).toBe("paid");
    expect((await getForecast1M()).base[0]).toBe("465000");

    // -------------------------------------------------------------------------
    // D. Multi-source persisted occurrence (scheduled_flow + subscription):
    //    stays active while either source is active; stops draining when BOTH
    //    become inactive; paid multi-source occurrence remains intact!
    // -------------------------------------------------------------------------
    const sfMultiRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `sfm-${crypto.randomUUID()}`),
      payload: {
        label: "Multi OC Flow",
        kind: "expense",
        amountMinor: "12300",
        currency: "PLN",
        cadence: "once",
        startOn: "2026-04-25",
        accountId: accId,
      },
    });
    expect(sfMultiRes.statusCode).toBe(201);
    const sfMulti = (
      sfMultiRes.json() as { scheduledFlow: { id: string; revision: string } }
    ).scheduledFlow;

    const subMultiRes = await app.inject({
      method: "POST",
      url: "/api/v1/subscriptions",
      headers: mutatingHeaders(owner, wsId, `subm-${crypto.randomUUID()}`),
      payload: {
        paymentMethodId: pmId,
        payee: "Multi OC Insurer",
        label: "Multi OC Sub",
        amountMinor: "12300",
        currency: "PLN",
        cadence: "yearly",
        anchorDay: 25,
        anchorMonth: 4,
        nextDueOn: "2026-04-25",
      },
    });
    expect(subMultiRes.statusCode).toBe(201);
    const subMulti = (
      subMultiRes.json() as { subscription: { id: string; revision: string } }
    ).subscription;

    const occMultiPlanRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `omult-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: "multi:policy:planned",
        dueOn: "2026-04-25",
        amountMinor: "-12300",
        currency: "PLN",
        scheduledFlowId: sfMulti.id,
        subscriptionId: subMulti.id,
      },
    });
    expect(occMultiPlanRes.statusCode).toBe(201);

    const multiPaidTxId = await postTx("-12300", "Multi OC Paid");
    const occMultiPaidRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `omultp-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: "multi:policy:paid",
        dueOn: "2026-05-25",
        amountMinor: "-12300",
        currency: "PLN",
        scheduledFlowId: sfMulti.id,
        subscriptionId: subMulti.id,
      },
    });
    expect(occMultiPaidRes.statusCode).toBe(201);
    const occMultiPaidId = (
      occMultiPaidRes.json() as { occurrence: { id: string } }
    ).occurrence.id;
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/forecast/occurrences/${occMultiPaidId}/match`,
          headers: mutatingHeaders(owner, wsId, `mmultp-${crypto.randomUUID()}`),
          payload: { transactionId: multiPaidTxId },
        })
      ).statusCode,
    ).toBe(200);

    // Opening = 465000 - 12300 = 452700; both active -> single -12300 deduction -> 440400
    expect((await getForecast1M()).base[0]).toBe("440400");

    // Deactivate ONLY subMulti (cancel via PATCH) -> sfMulti is still active -> still deducts -12300 (440400)!
    const cancelSubMultiRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/subscriptions/${subMulti.id}`,
      headers: mutatingHeaders(owner, wsId, `csm-${crypto.randomUUID()}`),
      payload: { status: "cancelled", revision: subMulti.revision },
    });
    expect(cancelSubMultiRes.statusCode).toBe(200);
    expect((await getForecast1M()).base[0]).toBe("440400");

    // Deactivate sfMulti too (pause via PATCH) -> BOTH sources inactive -> planned stops draining (452700), paid stays intact!
    const pauseSfMultiRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-flows/${sfMulti.id}`,
      headers: mutatingHeaders(owner, wsId, `psfm-${crypto.randomUUID()}`),
      payload: { status: "paused", revision: sfMulti.revision },
    });
    expect(pauseSfMultiRes.statusCode).toBe(200);

    const fcMultiInactive = await getForecast1M();
    expect(fcMultiInactive.base[0]).toBe("452700");
    expect(
      fcMultiInactive.occurrences.find((o) => o.key === "multi:policy:planned"),
    ).toBeUndefined();
    const multiPaidAfter = fcMultiInactive.occurrences.find(
      (o) => o.key === "multi:policy:paid",
    );
    expect(multiPaidAfter).toBeDefined();
    expect(multiPaidAfter!.state).toBe("paid");
    expect(multiPaidAfter!.transactionId).toBe(multiPaidTxId);
  }, 90_000);

  it("[Block A2 C4, I5, I6, I7 & Minor #13] blocks manual void on linked flow_occurrences (even when subscriptions_cards disabled), fixes deleteScheduledFlow lock ordering, prevents duplicate (source_fk, due_on) occurrences, rejects zero-amount matches, guards stale Forecast callbacks, and makes mergeDue strictly commutative", async () => {
    // 1. [Minor #13] mergeDue deterministic tie-breaker on amount.currency and amount.minor
    const itemUsd: Due = {
      source: "scheduled_flow",
      sourceId: "11111111-1111-4111-8111-111111111111",
      key: "tie:key:1",
      due: "2026-06-01",
      amount: { minor: -5000n, currency: "USD" },
      state: "planned",
    };
    const itemEurHigh: Due = {
      ...itemUsd,
      amount: { minor: -2000n, currency: "EUR" },
    };
    const itemEurLow: Due = {
      ...itemUsd,
      amount: { minor: -9000n, currency: "EUR" },
    };
    expect(mergeDue([itemUsd, itemEurHigh, itemEurLow])).toEqual(
      mergeDue([itemEurLow, itemUsd, itemEurHigh]),
    );
    expect(mergeDue([itemUsd, itemEurHigh, itemEurLow])[0]!.amount).toEqual({
      minor: -9000n,
      currency: "EUR",
    });

    // 2. [I7 & Minor #13] UI callback guard + zero-amount candidate filtering
    const occA = {
      id: null,
      scopeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      key: "occ:a",
      due: "2026-06-10",
      amount: { minor: "-5000", currency: "PLN" },
      scheduledFlowId: "11111111-1111-4111-8111-111111111111",
      subscriptionId: null,
      loanId: null,
      revision: null,
    };
    const occB = {
      ...occA,
      key: "occ:b",
      due: "2026-06-11",
    };
    // Stale async response for occA MUST NOT overwrite occB or re-populate null!
    expect(
      applyPersistedOccurrenceToSelection(occB, occA, {
        id: "99999999-9999-4999-8999-999999999999",
        revision: "1",
      }),
    ).toBe(occB);
    expect(
      applyPersistedOccurrenceToSelection(null, occA, {
        id: "99999999-9999-4999-8999-999999999999",
        revision: "1",
      }),
    ).toBeNull();
    expect(
      applyPersistedOccurrenceToSelection(occA, occA, {
        id: "99999999-9999-4999-8999-999999999999",
        revision: "1",
      }),
    ).toMatchObject({
      key: "occ:a",
      id: "99999999-9999-4999-8999-999999999999",
      revision: "1",
    });

    // Zero-amount transactions MUST be excluded for BOTH inflow and outflow occurrences!
    const zeroAndSignedTxs = [
      {
        id: "tx-zero",
        scopeId: occA.scopeId,
        amountMinor: "0",
        status: "posted" as const,
        postingKind: "ordinary" as const,
      },
      {
        id: "tx-out",
        scopeId: occA.scopeId,
        amountMinor: "-5000",
        status: "posted" as const,
        postingKind: "ordinary" as const,
      },
      {
        id: "tx-in",
        scopeId: occA.scopeId,
        amountMinor: "5000",
        status: "posted" as const,
        postingKind: "ordinary" as const,
      },
    ];
    expect(
      filterMatchCandidateTransactions(zeroAndSignedTxs, occA).map((t) => t.id),
    ).toEqual(["tx-out"]);
    expect(
      filterMatchCandidateTransactions(zeroAndSignedTxs, {
        ...occA,
        amount: { minor: "5000", currency: "PLN" },
      }).map((t) => t.id),
    ).toEqual(["tx-in"]);

    // 3. Full API + Postgres regression for C4, I5, I6, and Minor #13 backend zero-amount rejection
    const owner = await signUp("BlockA2ForecastOwner");
    const hh = await createHouseholdWorkspace(
      owner.userId,
      {
        name: "Block A2 Forecast Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = hh.workspace.id;
    const sharedScope: Scope = {
      workspace_id: wsId,
      scope_id: hh.sharedScopeId,
      owner_user_id: owner.userId,
      visibility: "shared",
    };

    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: mutatingHeaders(owner, wsId, `a2-mod-on-${crypto.randomUUID()}`),
          payload: { enabledModules: ["subscriptions_cards"] },
        })
      ).statusCode,
    ).toBe(200);

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: mutatingHeaders(owner, wsId, `a2-acc-${crypto.randomUUID()}`),
      payload: {
        name: "A2 Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "300000",
        openingBalanceOn: "2026-03-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accId = (accRes.json() as { account: { id: string } }).account.id;

    const sfRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `a2-sf-${crypto.randomUUID()}`),
      payload: {
        label: "A2 Rent",
        kind: "expense",
        amountMinor: "100000",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 15,
        startOn: "2026-04-15",
        accountId: accId,
      },
    });
    expect(sfRes.statusCode).toBe(201);
    const sfId = (sfRes.json() as { scheduledFlow: { id: string } }).scheduledFlow
      .id;

    // Create occurrence #1 on (sfId, 2026-04-15)
    const occ1Res = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `a2-o1-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: "a2:rent:key-alpha",
        dueOn: "2026-04-15",
        amountMinor: "-100000",
        currency: "PLN",
        scheduledFlowId: sfId,
      },
    });
    expect(occ1Res.statusCode).toBe(201);
    const occ1 = (
      occ1Res.json() as { occurrence: { id: string; revision: string } }
    ).occurrence;

    // [I6] Creating a second occurrence for the SAME (scheduledFlowId, dueOn) under a DIFFERENT key -> 409 DUPLICATE_OCCURRENCE!
    const dupDiffKeyRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, wsId, `a2-o1-dup-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: "a2:rent:key-beta",
        dueOn: "2026-04-15",
        amountMinor: "-100000",
        currency: "PLN",
        scheduledFlowId: sfId,
      },
    });
    expect(dupDiffKeyRes.statusCode).toBe(409);
    expect(dupDiffKeyRes.json()).toMatchObject({ code: "DUPLICATE_OCCURRENCE" });

    // [Minor #13] Backend match MUST reject a zero-amount transaction with 422 SIGN_MISMATCH!
    const zeroTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: mutatingHeaders(owner, wsId, `a2-ztx-${crypto.randomUUID()}`),
      payload: {
        accountId: accId,
        bookedOn: "2026-04-15",
        amountMinor: "0",
        payee: "Zero Notice",
        title: "Zero amount tx",
      },
    });
    expect(zeroTxRes.statusCode).toBe(201);
    const zeroTxId = (zeroTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    const matchZeroRes = await app.inject({
      method: "POST",
      url: `/api/v1/forecast/occurrences/${occ1.id}/match`,
      headers: mutatingHeaders(owner, wsId, `a2-mz-${crypto.randomUUID()}`),
      payload: { transactionId: zeroTxId },
    });
    expect(matchZeroRes.statusCode).toBe(422);
    expect(matchZeroRes.json()).toMatchObject({ code: "SIGN_MISMATCH" });

    // Post real outflow payment & match to occ1
    const paidTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: mutatingHeaders(owner, wsId, `a2-ptx-${crypto.randomUUID()}`),
      payload: {
        accountId: accId,
        bookedOn: "2026-04-15",
        amountMinor: "-100000",
        payee: "Landlord",
        title: "April Rent",
      },
    });
    expect(paidTxRes.statusCode).toBe(201);
    const paidTx = (
      paidTxRes.json() as { transaction: { id: string; revision: string } }
    ).transaction;

    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/forecast/occurrences/${occ1.id}/match`,
          headers: mutatingHeaders(owner, wsId, `a2-mp-${crypto.randomUUID()}`),
          payload: { transactionId: paidTx.id },
        })
      ).statusCode,
    ).toBe(200);

    // [C4] Manual voidTransaction MUST return 409 LINKED_FLOW_OCCURRENCE while subscriptions_cards is ENABLED!
    const voidWhileEnabled = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${paidTx.id}/void`,
      headers: mutatingHeaders(owner, wsId, `a2-v1-${crypto.randomUUID()}`),
      payload: { revision: paidTx.revision },
    });
    expect(voidWhileEnabled.statusCode).toBe(409);
    expect(voidWhileEnabled.json()).toMatchObject({
      code: "LINKED_FLOW_OCCURRENCE",
    });

    // [I5] deleteScheduledFlow MUST reject with 409 SCHEDULED_FLOW_HAS_PAID_OCCURRENCES under locked parent!
    const deleteHeaders = (idem: string) => {
      const { "content-type": _omit, ...rest } = mutatingHeaders(
        owner,
        wsId,
        idem,
      );
      return rest;
    };
    const delPaidSfRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/scheduled-flows/${sfId}`,
      headers: deleteHeaders(`a2-delsf-${crypto.randomUUID()}`),
    });
    expect(delPaidSfRes.statusCode).toBe(409);
    expect(delPaidSfRes.json()).toMatchObject({
      code: "SCHEDULED_FLOW_HAS_PAID_OCCURRENCES",
    });

    // [I6 read-side safety] Insert a crafted legacy duplicate persisted row for the same (sfId, 2026-05-15)
    // under two different occurrence_keys (planned vs paid) directly via SQL and prove loadDue / forecast
    // deterministically unifies them onto ONE single occurrence without double-counting!
    const mayPaidTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: mutatingHeaders(owner, wsId, `a2-m5tx-${crypto.randomUUID()}`),
      payload: {
        accountId: accId,
        bookedOn: "2026-05-15",
        amountMinor: "-100000",
        payee: "Landlord",
        title: "May Rent",
      },
    });
    expect(mayPaidTxRes.statusCode).toBe(201);
    const mayPaidTxId = (mayPaidTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    await withScope(
      hh.ctx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.flow_occurrences (
             workspace_id, scope_id, owner_user_id, visibility,
             occurrence_key, due_on, amount_minor, currency, state,
             scheduled_flow_id, transaction_id
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared',
              'crafted:may:key-1', DATE '2026-05-15', -100000, 'PLN', 'planned',
              $4::uuid, NULL),
             ($1::uuid, $2::uuid, $3::uuid, 'shared',
              'crafted:may:key-2', DATE '2026-05-15', -100000, 'PLN', 'paid',
              $4::uuid, $5::uuid)`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
            sfId,
            mayPaidTxId,
          ],
        );
      },
      { pool: appPool },
    );

    const unifiedDue = await withScope(
      hh.ctx,
      (tx) =>
        loadDue(tx, sharedScope, {
          from: "2026-05-01",
          to: "2026-06-01",
        }),
      { pool: appPool },
    );
    const mayItems = unifiedDue.filter((d) => d.due === "2026-05-15");
    expect(mayItems).toHaveLength(1);
    expect(mayItems[0]!.state).toBe("paid");
    expect(mayItems[0]!.key).toBe("crafted:may:key-1");

    // [C4] Disable subscriptions_cards -> manual voidTransaction MUST STILL return 409 LINKED_FLOW_OCCURRENCE!
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: mutatingHeaders(owner, wsId, `a2-mod-off-${crypto.randomUUID()}`),
          payload: { enabledModules: [] },
        })
      ).statusCode,
    ).toBe(200);

    const voidWhileDisabled = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${paidTx.id}/void`,
      headers: mutatingHeaders(owner, wsId, `a2-v2-${crypto.randomUUID()}`),
      payload: { revision: paidTx.revision },
    });
    expect(voidWhileDisabled.statusCode).toBe(409);
    expect(voidWhileDisabled.json()).toMatchObject({
      code: "LINKED_FLOW_OCCURRENCE",
    });

    // [I5] Re-enable module and verify concurrent deleteScheduledFlow vs createFlowOccurrence -> zero 40P01 deadlocks!
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: mutatingHeaders(owner, wsId, `a2-mod-on2-${crypto.randomUUID()}`),
          payload: { enabledModules: ["subscriptions_cards"] },
        })
      ).statusCode,
    ).toBe(200);

    const sfRaceRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `a2-sfr-${crypto.randomUUID()}`),
      payload: {
        label: "A2 Race Flow",
        kind: "expense",
        amountMinor: "5000",
        currency: "PLN",
        cadence: "once",
        startOn: "2026-06-20",
        accountId: accId,
      },
    });
    expect(sfRaceRes.statusCode).toBe(201);
    const sfRaceId = (sfRaceRes.json() as { scheduledFlow: { id: string } })
      .scheduledFlow.id;

    const [delOutcome, createOutcome] = await Promise.all([
      app.inject({
        method: "DELETE",
        url: `/api/v1/scheduled-flows/${sfRaceId}`,
        headers: deleteHeaders(`a2-delr-${crypto.randomUUID()}`),
      }),
      app.inject({
        method: "POST",
        url: "/api/v1/forecast/occurrences",
        headers: mutatingHeaders(owner, wsId, `a2-crer-${crypto.randomUUID()}`),
        payload: {
          occurrenceKey: "a2:race:occ",
          dueOn: "2026-06-20",
          amountMinor: "-5000",
          currency: "PLN",
          scheduledFlowId: sfRaceId,
        },
      }),
    ]);
    // Both serialize cleanly with zero 500 / 40P01 deadlock: delete succeeds (204),
    // create either wins before delete (201) or sees deleted parent (404)!
    expect(delOutcome.statusCode).toBe(204);
    expect([201, 404]).toContain(createOutcome.statusCode);
  }, 60_000);

  it("[Block A2 I7] guards the entire async Forecast match/candidate dialog lifecycle with a monotonic generation ref and AbortController", async () => {
    function deferred<T>() {
      let resolve!: (val: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    const scopeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const occA: MatchableOccurrence = {
      id: null,
      scopeId,
      key: "dialog:occ:a",
      due: "2026-06-10",
      amount: { minor: "-5000", currency: "PLN" },
      scheduledFlowId: "11111111-1111-4111-8111-111111111111",
      subscriptionId: null,
      loanId: null,
      revision: null,
    };
    const occB: MatchableOccurrence = {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      scopeId,
      key: "dialog:occ:b",
      due: "2026-06-15",
      amount: { minor: "-8000", currency: "PLN" },
      scheduledFlowId: "22222222-2222-4222-8222-222222222222",
      subscriptionId: null,
      loanId: null,
      revision: "3",
    };

    const txA: MatchCandidateTransaction = {
      id: "tx-a-out",
      scopeId,
      amountMinor: "-5000",
      status: "posted",
      postingKind: "ordinary",
    };
    const txB: MatchCandidateTransaction = {
      id: "tx-b-out",
      scopeId,
      amountMinor: "-8000",
      status: "posted",
      postingKind: "ordinary",
    };

    // Harness mirroring Forecast.tsx dialog state
    const guard = new MatchDialogSessionGuard();
    let openOccurrence: MatchableOccurrence | null = null;
    let candidates: MatchCandidateTransaction[] = [];
    let selectedTxId = "";
    let loadingCandidates = false;
    let submitting = false;
    let error: string | null = null;
    let toastCount = 0;
    let refreshCount = 0;
    let listOccurrences: MatchableOccurrence[] = [occA, occB];

    const closeDialog = () => {
      guard.invalidate();
      openOccurrence = null;
      candidates = [];
      loadingCandidates = false;
      selectedTxId = "";
      submitting = false;
      error = null;
    };

    // 1. Candidate fetch race: open A (pending), close A, open B (resolves txB),
    //    then resolve A's stale fetch -> A's AbortSignal MUST be aborted and B's state MUST stay intact!
    const fetchADeferred = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    let fetchASignal: AbortSignal | undefined;
    const fetchA: MatchFetcher = (_input, init) => {
      fetchASignal = init?.signal ?? undefined;
      return fetchADeferred.promise;
    };
    const openAPromise = openMatchDialogLifecycle({
      guard,
      occurrence: occA,
      view: "all",
      fetcher: fetchA,
      setOccurrence: (o) => { openOccurrence = o; },
      setCandidates: (c) => { candidates = c; },
      setSelectedTxId: (v) => { selectedTxId = v; },
      setError: (e) => { error = e; },
      setSubmitting: (s) => { submitting = s; },
      setLoadingCandidates: (l) => { loadingCandidates = l; },
    });
    expect(openOccurrence).toBe(occA);
    expect(loadingCandidates).toBe(true);
    expect(fetchASignal?.aborted).toBe(false);

    closeDialog();
    expect(fetchASignal?.aborted).toBe(true);
    expect(openOccurrence).toBeNull();
    expect(loadingCandidates).toBe(false);

    const fetchB: MatchFetcher = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ transactions: [txB] }),
    });
    await openMatchDialogLifecycle({
      guard,
      occurrence: occB,
      view: "all",
      fetcher: fetchB,
      setOccurrence: (o) => { openOccurrence = o; },
      setCandidates: (c) => { candidates = c; },
      setSelectedTxId: (v) => { selectedTxId = v; },
      setError: (e) => { error = e; },
      setSubmitting: (s) => { submitting = s; },
      setLoadingCandidates: (l) => { loadingCandidates = l; },
    });
    expect(openOccurrence).toBe(occB);
    expect(candidates).toEqual([txB]);
    expect(loadingCandidates).toBe(false);

    // Late resolution of stale fetch A MUST NOT overwrite B's candidates or loading flag!
    fetchADeferred.resolve({
      ok: true,
      status: 200,
      json: async () => ({ transactions: [txA] }),
    });
    await openAPromise;
    expect(openOccurrence).toBe(occB);
    expect(candidates).toEqual([txB]);
    expect(loadingCandidates).toBe(false);

    // 2. In-flight submit A succeeds AFTER closing A & opening B ->
    //    Dialog B stays OPEN with B's candidates & no error, while forecast list refreshes!
    closeDialog();
    await openMatchDialogLifecycle({
      guard,
      occurrence: occA,
      view: "all",
      fetcher: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ transactions: [txA] }),
      }),
      setOccurrence: (o) => { openOccurrence = o; },
      setCandidates: (c) => { candidates = c; },
      setSelectedTxId: (v) => { selectedTxId = v; },
      setError: (e) => { error = e; },
      setSubmitting: (s) => { submitting = s; },
      setLoadingCandidates: (l) => { loadingCandidates = l; },
    });
    const matchAStarted = deferred<void>();
    const matchADeferred = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    const submitAPromise = submitMatchDialogLifecycle({
      guard,
      occurrence: occA,
      transactionId: txA.id,
      view: "all",
      fetchCsrfToken: async () => "csrf-1",
      createIdempotencyKey: (p) => `${p}-1`,
      fetcher: (input) => {
        if (input === "/api/v1/forecast/occurrences") {
          return Promise.resolve({
            ok: true,
            status: 201,
            json: async () => ({
              occurrence: { id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", revision: "1" },
            }),
          });
        }
        matchAStarted.resolve();
        return matchADeferred.promise;
      },
      resolveErrorMessage: (r) => `ERR:${r.errorCode ?? r.status}`,
      genericErrorMessage: "ERR:GENERIC",
      setSubmitting: (s) => { submitting = s; },
      setError: (e) => { error = e; },
      onListOccurrencePersisted: (target, persisted) => {
        listOccurrences = applyPersistedOccurrenceToList(listOccurrences, target, persisted);
      },
      onDialogOccurrencePersisted: (target, persisted) => {
        openOccurrence = applyPersistedOccurrenceToSelection(openOccurrence, target, persisted);
      },
      closeDialog,
      onSuccessToast: () => { toastCount += 1; },
      refreshForecast: async () => { refreshCount += 1; },
    });

    // Wait until /match is genuinely in flight, THEN switch from dialog A to dialog B
    await matchAStarted.promise;
    closeDialog();
    await openMatchDialogLifecycle({
      guard,
      occurrence: occB,
      view: "all",
      fetcher: fetchB,
      setOccurrence: (o) => { openOccurrence = o; },
      setCandidates: (c) => { candidates = c; },
      setSelectedTxId: (v) => { selectedTxId = v; },
      setError: (e) => { error = e; },
      setSubmitting: (s) => { submitting = s; },
      setLoadingCandidates: (l) => { loadingCandidates = l; },
    });

    // Now resolve A's /match with 200 OK
    matchADeferred.resolve({
      ok: true,
      status: 200,
      json: async () => ({
        occurrence: { id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", revision: "2" },
      }),
    });
    await submitAPromise;

    // Dialog B MUST remain open and untouched, while A's server success refreshed the forecast!
    expect(openOccurrence).toBe(occB);
    expect(candidates).toEqual([txB]);
    expect(error).toBeNull();
    expect(submitting).toBe(false);
    expect(toastCount).toBe(1);
    expect(refreshCount).toBe(1);
    expect(listOccurrences[0]!.id).toBe("aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa");

    // 3. In-flight submit A fails (422 SIGN_MISMATCH) AFTER switching to B ->
    //    A's error MUST NEVER appear in dialog B!
    const failMatchStarted = deferred<void>();
    const failMatchDeferred = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    closeDialog();
    await openMatchDialogLifecycle({
      guard,
      occurrence: occA,
      view: "all",
      fetcher: async () => ({ ok: true, status: 200, json: async () => ({ transactions: [txA] }) }),
      setOccurrence: (o) => { openOccurrence = o; },
      setCandidates: (c) => { candidates = c; },
      setSelectedTxId: (v) => { selectedTxId = v; },
      setError: (e) => { error = e; },
      setSubmitting: (s) => { submitting = s; },
      setLoadingCandidates: (l) => { loadingCandidates = l; },
    });
    const submitAFailPromise = submitMatchDialogLifecycle({
      guard,
      occurrence: { ...occA, id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", revision: "1" },
      transactionId: txA.id,
      view: "all",
      fetchCsrfToken: async () => "csrf-2",
      createIdempotencyKey: (p) => `${p}-2`,
      fetcher: () => {
        failMatchStarted.resolve();
        return failMatchDeferred.promise;
      },
      resolveErrorMessage: (r) => `ERR:${r.errorCode ?? r.status}`,
      genericErrorMessage: "ERR:GENERIC",
      setSubmitting: (s) => { submitting = s; },
      setError: (e) => { error = e; },
      onListOccurrencePersisted: () => {},
      onDialogOccurrencePersisted: () => {},
      closeDialog,
      onSuccessToast: () => { toastCount += 1; },
      refreshForecast: async () => { refreshCount += 1; },
    });

    await failMatchStarted.promise;
    closeDialog();
    await openMatchDialogLifecycle({
      guard,
      occurrence: occB,
      view: "all",
      fetcher: fetchB,
      setOccurrence: (o) => { openOccurrence = o; },
      setCandidates: (c) => { candidates = c; },
      setSelectedTxId: (v) => { selectedTxId = v; },
      setError: (e) => { error = e; },
      setSubmitting: (s) => { submitting = s; },
      setLoadingCandidates: (l) => { loadingCandidates = l; },
    });

    failMatchDeferred.resolve({
      ok: false,
      status: 422,
      json: async () => ({ code: "SIGN_MISMATCH" }),
    });
    await submitAFailPromise;
    expect(openOccurrence).toBe(occB);
    expect(error).toBeNull();
    expect(candidates).toEqual([txB]);
    expect(submitting).toBe(false);

    // 4. In-flight submit A rejects with network error AFTER switching to B -> B stays clean!
    const rejectStarted = deferred<void>();
    const rejectDeferred = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    closeDialog();
    await openMatchDialogLifecycle({
      guard,
      occurrence: occA,
      view: "all",
      fetcher: async () => ({ ok: true, status: 200, json: async () => ({ transactions: [txA] }) }),
      setOccurrence: (o) => { openOccurrence = o; },
      setCandidates: (c) => { candidates = c; },
      setSelectedTxId: (v) => { selectedTxId = v; },
      setError: (e) => { error = e; },
      setSubmitting: (s) => { submitting = s; },
      setLoadingCandidates: (l) => { loadingCandidates = l; },
    });
    const submitARejectPromise = submitMatchDialogLifecycle({
      guard,
      occurrence: { ...occA, id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", revision: "1" },
      transactionId: txA.id,
      view: "all",
      fetchCsrfToken: async () => "csrf-3",
      createIdempotencyKey: (p) => `${p}-3`,
      fetcher: () => {
        rejectStarted.resolve();
        return rejectDeferred.promise;
      },
      resolveErrorMessage: (r) => `ERR:${r.errorCode ?? r.status}`,
      genericErrorMessage: "ERR:GENERIC",
      setSubmitting: (s) => { submitting = s; },
      setError: (e) => { error = e; },
      onListOccurrencePersisted: () => {},
      onDialogOccurrencePersisted: () => {},
      closeDialog,
      onSuccessToast: () => { toastCount += 1; },
      refreshForecast: async () => { refreshCount += 1; },
    });
    await rejectStarted.promise;
    closeDialog();
    await openMatchDialogLifecycle({
      guard,
      occurrence: occB,
      view: "all",
      fetcher: fetchB,
      setOccurrence: (o) => { openOccurrence = o; },
      setCandidates: (c) => { candidates = c; },
      setSelectedTxId: (v) => { selectedTxId = v; },
      setError: (e) => { error = e; },
      setSubmitting: (s) => { submitting = s; },
      setLoadingCandidates: (l) => { loadingCandidates = l; },
    });
    rejectDeferred.reject(new Error("network offline"));
    await submitARejectPromise;
    expect(openOccurrence).toBe(occB);
    expect(error).toBeNull();
    expect(submitting).toBe(false);

    // 5. Closing dialog A while fetchCsrfToken() is pending aborts before issuing any mutation!
    const csrfDeferred = deferred<string>();
    let mutationCalled = false;
    closeDialog();
    await openMatchDialogLifecycle({
      guard,
      occurrence: occA,
      view: "all",
      fetcher: async () => ({ ok: true, status: 200, json: async () => ({ transactions: [txA] }) }),
      setOccurrence: (o) => { openOccurrence = o; },
      setCandidates: (c) => { candidates = c; },
      setSelectedTxId: (v) => { selectedTxId = v; },
      setError: (e) => { error = e; },
      setSubmitting: (s) => { submitting = s; },
      setLoadingCandidates: (l) => { loadingCandidates = l; },
    });
    const csrfSubmitPromise = submitMatchDialogLifecycle({
      guard,
      occurrence: occA,
      transactionId: txA.id,
      view: "all",
      fetchCsrfToken: () => csrfDeferred.promise,
      createIdempotencyKey: (p) => `${p}-4`,
      fetcher: async () => {
        mutationCalled = true;
        return { ok: true, status: 200, json: async () => ({}) };
      },
      resolveErrorMessage: () => "ERR",
      genericErrorMessage: "ERR:GENERIC",
      setSubmitting: (s) => { submitting = s; },
      setError: (e) => { error = e; },
      onListOccurrencePersisted: () => {},
      onDialogOccurrencePersisted: () => {},
      closeDialog,
      onSuccessToast: () => {},
      refreshForecast: async () => {},
    });
    closeDialog();
    csrfDeferred.resolve("csrf-4");
    await csrfSubmitPromise;
    expect(mutationCalled).toBe(false);

    // 6. Unmounting Forecast while /match POST is in flight skips post-unmount
    //    onListOccurrencePersisted, onSuccessToast, and refreshForecast callbacks!
    let mounted = true;
    let postUnmountListCalls = 0;
    let postUnmountToastCalls = 0;
    let postUnmountRefreshCalls = 0;
    const unmountCreateStarted = deferred<void>();
    const unmountCreateDeferred = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    const unmountMatchDeferred = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    closeDialog();
    await openMatchDialogLifecycle({
      guard,
      occurrence: occA,
      view: "all",
      fetcher: async () => ({ ok: true, status: 200, json: async () => ({ transactions: [txA] }) }),
      setOccurrence: (o) => { openOccurrence = o; },
      setCandidates: (c) => { candidates = c; },
      setSelectedTxId: (v) => { selectedTxId = v; },
      setError: (e) => { error = e; },
      setSubmitting: (s) => { submitting = s; },
      setLoadingCandidates: (l) => { loadingCandidates = l; },
    });
    const unmountSubmitPromise = submitMatchDialogLifecycle({
      guard,
      occurrence: occA,
      transactionId: txA.id,
      view: "all",
      fetchCsrfToken: async () => "csrf-5",
      createIdempotencyKey: (p) => `${p}-5`,
      fetcher: (input) => {
        if (input === "/api/v1/forecast/occurrences") {
          unmountCreateStarted.resolve();
          return unmountCreateDeferred.promise;
        }
        return unmountMatchDeferred.promise;
      },
      resolveErrorMessage: () => "ERR",
      genericErrorMessage: "ERR:GENERIC",
      setSubmitting: (s) => { submitting = s; },
      setError: (e) => { error = e; },
      onListOccurrencePersisted: () => { postUnmountListCalls += 1; },
      onDialogOccurrencePersisted: () => {},
      closeDialog,
      onSuccessToast: () => { postUnmountToastCalls += 1; },
      refreshForecast: async () => { postUnmountRefreshCalls += 1; },
      isMounted: () => mounted,
    });
    await unmountCreateStarted.promise;
    // Simulate Forecast component unmount while requests are in flight
    mounted = false;
    guard.invalidate();
    unmountCreateDeferred.resolve({
      ok: true,
      status: 201,
      json: async () => ({
        occurrence: { id: "aaaaaaaa-5555-4555-8555-aaaaaaaaaaaa", revision: "1" },
      }),
    });
    unmountMatchDeferred.resolve({
      ok: true,
      status: 200,
      json: async () => ({
        occurrence: { id: "aaaaaaaa-5555-4555-8555-aaaaaaaaaaaa", revision: "2" },
      }),
    });
    await unmountSubmitPromise;
    expect(postUnmountListCalls).toBe(0);
    expect(postUnmountToastCalls).toBe(0);
    expect(postUnmountRefreshCalls).toBe(0);
    void selectedTxId;
  });

  it("[Block A2 Forecast Precedence] persisted planned flow_occurrences ALWAYS win over virtual scheduled projections regardless of amount sign or magnitude", async () => {
    const owner = await signUp("PersistedPrecedenceOwner");
    const hh = await createHouseholdWorkspace(
      owner.userId,
      {
        name: "Persisted Precedence Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = hh.workspace.id;
    const sharedScope: Scope = {
      workspace_id: wsId,
      scope_id: hh.sharedScopeId,
      owner_user_id: owner.userId,
      visibility: "shared",
    };

    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: mutatingHeaders(owner, wsId, `pp-mod-${crypto.randomUUID()}`),
          payload: { enabledModules: ["subscriptions_cards"] },
        })
      ).statusCode,
    ).toBe(200);

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: mutatingHeaders(owner, wsId, `pp-acc-${crypto.randomUUID()}`),
      payload: {
        name: "Precedence Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-03-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accId = (accRes.json() as { account: { id: string } }).account.id;

    // Expense template: -10000 PLN monthly on the 15th
    const expSfRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `pp-esf-${crypto.randomUUID()}`),
      payload: {
        label: "Variable Utility",
        kind: "expense",
        amountMinor: "10000",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 15,
        startOn: "2026-04-15",
        accountId: accId,
      },
    });
    expect(expSfRes.statusCode).toBe(201);
    const expSfId = (expSfRes.json() as { scheduledFlow: { id: string } })
      .scheduledFlow.id;

    // Income template: +10000 PLN monthly on the 20th
    const incSfRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(owner, wsId, `pp-isf-${crypto.randomUUID()}`),
      payload: {
        label: "Variable Bonus",
        kind: "income",
        amountMinor: "10000",
        currency: "PLN",
        cadence: "monthly",
        anchorDay: 20,
        startOn: "2026-04-20",
        accountId: accId,
      },
    });
    expect(incSfRes.statusCode).toBe(201);
    const incSfId = (incSfRes.json() as { scheduledFlow: { id: string } })
      .scheduledFlow.id;

    // Persist 4 planned overrides covering BOTH directions around the 10000 template:
    // - Expense Apr: -5000 (greater signed value than -10000 -> previously clobbered!)
    // - Expense May: -15000 (lesser signed value than -10000)
    // - Income  Apr: +5000 (lesser signed value than +10000)
    // - Income  May: +15000 (greater signed value than +10000 -> previously clobbered!)
    async function createPlannedOverride(
      key: string,
      dueOn: string,
      amountMinor: string,
      scheduledFlowId: string,
    ) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/forecast/occurrences",
        headers: mutatingHeaders(owner, wsId, `pp-occ-${crypto.randomUUID()}`),
        payload: {
          occurrenceKey: key,
          dueOn,
          amountMinor,
          currency: "PLN",
          scheduledFlowId,
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return (res.json() as { occurrence: { id: string; revision: string } })
        .occurrence;
    }

    const expApr = await createPlannedOverride(
      `scheduled_flow:${expSfId}:2026-04-15`,
      "2026-04-15",
      "-5000",
      expSfId,
    );
    const expMay = await createPlannedOverride(
      `scheduled_flow:${expSfId}:2026-05-15`,
      "2026-05-15",
      "-15000",
      expSfId,
    );
    const incApr = await createPlannedOverride(
      `scheduled_flow:${incSfId}:2026-04-20`,
      "2026-04-20",
      "5000",
      incSfId,
    );
    const incMay = await createPlannedOverride(
      `scheduled_flow:${incSfId}:2026-05-20`,
      "2026-05-20",
      "15000",
      incSfId,
    );

    const resolved = await withScope(
      hh.ctx,
      (tx) =>
        loadDueWithMeta(tx, sharedScope, {
          from: "2026-04-01",
          to: "2026-07-01",
        }),
      { pool: appPool },
    );

    const byKeyDue = new Map(resolved.map((r) => [`${r.key}|${r.due}`, r]));
    expect(byKeyDue.get(`scheduled_flow:${expSfId}:2026-04-15|2026-04-15`)).toMatchObject({
      occurrenceId: expApr.id,
      revision: expApr.revision,
      amount: { minor: -5000n, currency: "PLN" },
      state: "planned",
    });
    expect(byKeyDue.get(`scheduled_flow:${expSfId}:2026-05-15|2026-05-15`)).toMatchObject({
      occurrenceId: expMay.id,
      revision: expMay.revision,
      amount: { minor: -15000n, currency: "PLN" },
      state: "planned",
    });
    expect(byKeyDue.get(`scheduled_flow:${incSfId}:2026-04-20|2026-04-20`)).toMatchObject({
      occurrenceId: incApr.id,
      revision: incApr.revision,
      amount: { minor: 5000n, currency: "PLN" },
      state: "planned",
    });
    expect(byKeyDue.get(`scheduled_flow:${incSfId}:2026-05-20|2026-05-20`)).toMatchObject({
      occurrenceId: incMay.id,
      revision: incMay.revision,
      amount: { minor: 15000n, currency: "PLN" },
      state: "planned",
    });
    // Unmaterialized June occurrences still project template defaults with occurrenceId = null
    expect(byKeyDue.get(`scheduled_flow:${expSfId}:2026-06-15|2026-06-15`)).toMatchObject({
      occurrenceId: null,
      revision: null,
      amount: { minor: -10000n, currency: "PLN" },
      state: "planned",
    });
    expect(byKeyDue.get(`scheduled_flow:${incSfId}:2026-06-20|2026-06-20`)).toMatchObject({
      occurrenceId: null,
      revision: null,
      amount: { minor: 10000n, currency: "PLN" },
      state: "planned",
    });

    // Verify HTTP GET /api/v1/forecast returns the exact persisted amounts, IDs, revisions, and balance!
    const fcRes = await app.inject({
      method: "GET",
      url: "/api/v1/forecast?months=3&view=ours&asOf=2026-04-01",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(fcRes.statusCode, fcRes.body).toBe(200);
    const fc = fcRes.json() as {
      base: string[];
      occurrences: Array<{
        id: string | null;
        revision: string | null;
        key: string;
        due: string;
        amount: { minor: string; currency: string };
      }>;
    };
    const fcExpApr = fc.occurrences.find((o) => o.due === "2026-04-15");
    const fcExpMay = fc.occurrences.find((o) => o.due === "2026-05-15");
    const fcIncApr = fc.occurrences.find((o) => o.due === "2026-04-20");
    const fcIncMay = fc.occurrences.find((o) => o.due === "2026-05-20");
    expect(fcExpApr).toMatchObject({
      id: expApr.id,
      revision: expApr.revision,
      amount: { minor: "-5000", currency: "PLN" },
    });
    expect(fcExpMay).toMatchObject({
      id: expMay.id,
      revision: expMay.revision,
      amount: { minor: "-15000", currency: "PLN" },
    });
    expect(fcIncApr).toMatchObject({
      id: incApr.id,
      revision: incApr.revision,
      amount: { minor: "5000", currency: "PLN" },
    });
    expect(fcIncMay).toMatchObject({
      id: incMay.id,
      revision: incMay.revision,
      amount: { minor: "15000", currency: "PLN" },
    });
    // April net = -5000 + 5000 = 0, May net = -15000 + 15000 = 0, June net = -10000 + 10000 = 0
    expect(fc.base).toEqual(["100000", "100000", "100000"]);
  }, 60_000);

  it("forecastMatchController forwards contractPaymentId for both standalone and shared subscription+contract occurrences accepted by CreateFlowOccurrenceBodySchema (I4)", async () => {
    const scopeId = crypto.randomUUID();
    const standaloneCpId = crypto.randomUUID();
    const sharedSubId = crypto.randomUUID();
    const sharedCpId = crypto.randomUUID();
    const txId = crypto.randomUUID();

    const capturedCreateBodies: unknown[] = [];
    const mockFetcher: MatchFetcher = async (input, init) => {
      if (input === "/api/v1/forecast/occurrences" && init?.method === "POST") {
        const parsedBody = JSON.parse(String(init.body));
        capturedCreateBodies.push(parsedBody);
        return {
          ok: true,
          status: 201,
          json: async () => ({
            occurrence: { id: crypto.randomUUID(), revision: "1" },
          }),
        };
      }
      if (input.endsWith("/match") && init?.method === "POST") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            occurrence: { id: crypto.randomUUID(), revision: "2" },
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${input}`);
    };

    const standaloneOcc: MatchableOccurrence = {
      id: null,
      scopeId,
      key: `contract:${standaloneCpId}:2027-06-15`,
      due: "2027-06-15",
      amount: { minor: "-45000", currency: "PLN" },
      scheduledFlowId: null,
      subscriptionId: null,
      loanId: null,
      contractPaymentId: standaloneCpId,
      revision: null,
    };

    const standaloneRes = await executeOccurrenceMatch({
      occurrence: standaloneOcc,
      transactionId: txId,
      view: "all",
      csrfToken: "csrf-test",
      createIdempotencyKey: (p) => `${p}-${crypto.randomUUID()}`,
      fetcher: mockFetcher,
    });
    expect(standaloneRes.ok).toBe(true);

    const sharedOcc: MatchableOccurrence = {
      id: null,
      scopeId,
      key: `subscription:${sharedSubId}:2027-06-20`,
      due: "2027-06-20",
      amount: { minor: "-8000", currency: "PLN" },
      scheduledFlowId: null,
      subscriptionId: sharedSubId,
      loanId: null,
      contractPaymentId: sharedCpId,
      revision: null,
    };

    const sharedRes = await executeOccurrenceMatch({
      occurrence: sharedOcc,
      transactionId: txId,
      view: "all",
      csrfToken: "csrf-test",
      createIdempotencyKey: (p) => `${p}-${crypto.randomUUID()}`,
      fetcher: mockFetcher,
    });
    expect(sharedRes.ok).toBe(true);

    expect(capturedCreateBodies).toHaveLength(2);
    const parsedStandalone = CreateFlowOccurrenceBodySchema.parse(
      capturedCreateBodies[0],
    );
    expect(parsedStandalone.contractPaymentId).toBe(standaloneCpId);
    expect(parsedStandalone.subscriptionId).toBeUndefined();

    const parsedShared = CreateFlowOccurrenceBodySchema.parse(
      capturedCreateBodies[1],
    );
    expect(parsedShared.subscriptionId).toBe(sharedSubId);
    expect(parsedShared.contractPaymentId).toBe(sharedCpId);
  });
});
