import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import {
  ACCOUNT_MAPPING_CONFIRMATION_REQUIRED_CODE,
} from "../../apps/api/src/banks.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  enqueueJob,
  runJobWithResult,
  tickSchedules,
} from "../../apps/api/src/jobs.js";
import { buildServer } from "../../apps/api/src/server.js";
import {
  BANK_SYNC_CONNECTION_JOB_KIND,
  BANK_SYNC_INTERVAL_SECONDS,
  reminders,
  SyncCursorLoopError,
  sync,
  syncDetailed,
} from "../../apps/api/src/sync.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  balance,
  type BankRef,
  type Ctx,
  type Id,
} from "../../packages/core/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  BankConsentExpiredError,
  BankRateLimitError,
  createEnableProvider,
  ENABLE_BANKING_API_ORIGIN,
  ENABLE_BANKING_PROVIDER_ID,
  EnableBankingHttpError,
  type EnableFetch,
  type EnableFetchResponse,
} from "../../packages/providers/src/enable.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

const FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures",
);
const aisFixture = JSON.parse(
  readFileSync(path.join(FIXTURE_DIR, "ais.json"), "utf8"),
) as {
  readonly accountUid: string;
  readonly iban: string;
  readonly balances: unknown;
  readonly transactionsPage1: {
    readonly transactions: readonly unknown[];
    readonly continuation_key: string;
  };
  readonly transactionsPage2AfterResume: {
    readonly transactions: readonly unknown[];
    readonly continuation_key: null;
  };
  readonly transactionsLoopPages: {
    readonly page1: {
      readonly transactions: readonly unknown[];
      readonly continuation_key: string;
    };
    readonly page2Cycle: {
      readonly transactions: readonly unknown[];
      readonly continuation_key: string;
    };
  };
  readonly consents: {
    readonly days90: { readonly issuedAt: string; readonly validUntil: string; readonly days: number };
    readonly days180: { readonly issuedAt: string; readonly validUntil: string; readonly days: number };
    readonly days45: { readonly issuedAt: string; readonly validUntil: string; readonly days: number };
  };
};

function makeJsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): EnableFetchResponse {
  const text = body === undefined ? "" : JSON.stringify(body);
  const lowerHeaders = new Map<string, string>([
    ["content-type", "application/json"],
    ...Object.entries(headers).map(
      ([k, v]) => [k.toLowerCase(), v] as [string, string],
    ),
  ]);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get(name: string) {
        return lowerHeaders.get(name.toLowerCase()) ?? null;
      },
    },
    async text() {
      return text;
    },
  };
}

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

describe("M2-06 · Enable Banking pull(), pending/booked separation & typed errors", () => {
  const appId = crypto.randomUUID();
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const dummyCtx: Ctx = {
    workspace_id: crypto.randomUUID(),
    user_id: crypto.randomUUID(),
    role: "owner",
  };

  it("calls ONLY /accounts/{id}/transactions and /accounts/{id}/balances, separates BOOK from PDNG with exact bigint minor units", async () => {
    const requestedUrls: string[] = [];
    const provider = createEnableProvider({
      appId,
      privateKeyPem: privateKey,
      fetchImpl: async (url, init) => {
        requestedUrls.push(`${init.method} ${url}`);
        const parsed = new URL(url);
        if (parsed.pathname === `/accounts/${aisFixture.accountUid}/balances`) {
          return makeJsonResponse(200, aisFixture.balances);
        }
        if (
          parsed.pathname === `/accounts/${aisFixture.accountUid}/transactions`
        ) {
          const cont = parsed.searchParams.get("continuation_key");
          if (!cont) {
            return makeJsonResponse(200, aisFixture.transactionsPage1);
          }
          return makeJsonResponse(200, aisFixture.transactionsPage2AfterResume);
        }
        throw new Error(`Unexpected endpoint: ${url}`);
      },
    });

    const page1 = await provider.pull(
      dummyCtx,
      { id: aisFixture.accountUid, provider: ENABLE_BANKING_PROVIDER_ID },
      "2027-02-26",
      null,
    );

    expect(requestedUrls).toEqual([
      `GET ${ENABLE_BANKING_API_ORIGIN}/accounts/${aisFixture.accountUid}/transactions?date_from=2027-02-26`,
      `GET ${ENABLE_BANKING_API_ORIGIN}/accounts/${aisFixture.accountUid}/balances`,
    ]);
    // ONLY BOOK rows in page1.rows; PDNG kept strictly separate!
    expect(page1.rows).toHaveLength(1);
    expect(page1.rows[0]).toMatchObject({
      sourceId: "a",
      booked: "2027-03-08",
      occurred: "2027-03-07",
      amount: { minor: -4950n, currency: "PLN" },
      payee: "Biedronka 1042",
    });
    expect(page1.pendingCount).toBe(1);
    expect(page1.pendingRows).toHaveLength(1);
    expect(page1.pendingRows?.[0]?.sourceId).toBe("b");
    expect(page1.next).toBe("cursor-page-2");
    expect(page1.balance).toEqual({ minor: 245075n, currency: "PLN" });
  });

  it("parses 429 Retry-After (both delta-seconds and HTTP-date) into BankRateLimitError and maps 401/403/404/410 to BankConsentExpiredError", async () => {
    const fixedNow = Date.parse("2027-03-10T10:00:00.000Z");

    // 1. Delta-seconds Retry-After
    const deltaProvider = createEnableProvider({
      appId,
      privateKeyPem: privateKey,
      now: () => fixedNow,
      fetchImpl: async () =>
        makeJsonResponse(
          429,
          { code: "RATE_LIMIT_EXCEEDED", message: "Too many AIS requests" },
          { "retry-after": "120" },
        ),
    });
    await expect(
      deltaProvider.pull(
        dummyCtx,
        { id: aisFixture.accountUid, provider: ENABLE_BANKING_PROVIDER_ID },
        "2027-03-01",
        null,
      ),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(BankRateLimitError);
      const rateErr = err as BankRateLimitError;
      expect(rateErr.upstreamStatus).toBe(429);
      expect(rateErr.retryAfterSeconds).toBe(120);
      expect(rateErr.retryAfterAt).toBe("2027-03-10T10:02:00.000Z");
      return true;
    });

    // 2. HTTP-date Retry-After
    const httpDateProvider = createEnableProvider({
      appId,
      privateKeyPem: privateKey,
      now: () => fixedNow,
      fetchImpl: async () =>
        makeJsonResponse(
          429,
          { message: "ASPSP rate limited" },
          { "retry-after": "Wed, 10 Mar 2027 10:05:00 GMT" },
        ),
    });
    await expect(
      httpDateProvider.pull(
        dummyCtx,
        { id: aisFixture.accountUid, provider: ENABLE_BANKING_PROVIDER_ID },
        "2027-03-01",
        null,
      ),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(BankRateLimitError);
      const rateErr = err as BankRateLimitError;
      expect(rateErr.retryAfterSeconds).toBe(300);
      expect(rateErr.retryAfterAt).toBe("2027-03-10T10:05:00.000Z");
      return true;
    });

    // 3. 401, 403, 404, 410 -> BankConsentExpiredError
    for (const status of [401, 403, 404, 410] as const) {
      const expiredProvider = createEnableProvider({
        appId,
        privateKeyPem: privateKey,
        now: () => fixedNow,
        fetchImpl: async () =>
          makeJsonResponse(status, {
            code: "EXPIRED_SESSION",
            message: `Session rejected with HTTP ${status}`,
          }),
      });
      await expect(
        expiredProvider.pull(
          dummyCtx,
          { id: aisFixture.accountUid, provider: ENABLE_BANKING_PROVIDER_ID },
          "2027-03-01",
          null,
        ),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(BankConsentExpiredError);
        expect((err as BankConsentExpiredError).upstreamStatus).toBe(status);
        return true;
      });
    }
  });
});

describe("M2-06 · Consent renewal reminders [14, 7, 1] for any consent length", () => {
  it("emits [14, 7, 1] strictly once each for 90-day, 180-day, and arbitrary 45-day consents", () => {
    const cases = [
      aisFixture.consents.days90,
      aisFixture.consents.days180,
      aisFixture.consents.days45,
    ];

    for (const consent of cases) {
      const validUntilMs = Date.parse(consent.validUntil);
      const sent: number[] = [];
      const emittedOrder: number[] = [];

      // Sweep day-by-day from issuedAt through 2 days past validUntil (with duplicate evaluations per day)
      for (let daysBefore = consent.days; daysBefore >= -2; daysBefore -= 1) {
        const nowIso = new Date(
          validUntilMs - daysBefore * 24 * 60 * 60 * 1000,
        ).toISOString();

        // First evaluation on this day
        const dueFirst = reminders(consent.validUntil, nowIso, sent);
        for (const w of dueFirst) {
          emittedOrder.push(w);
          sent.push(w);
        }

        // Immediate repeat evaluation on the same day MUST emit 0 duplicates
        const dueRepeat = reminders(consent.validUntil, nowIso, sent);
        expect(dueRepeat).toEqual([]);
      }

      expect(emittedOrder).toEqual([14, 7, 1]);
      expect(sent).toEqual([14, 7, 1]);

      // Stateless reminders(validUntil, now) boundary checks
      expect(
        reminders(
          consent.validUntil,
          new Date(validUntilMs - 15 * 24 * 60 * 60 * 1000).toISOString(),
        ),
      ).toEqual([]);
      expect(
        reminders(
          consent.validUntil,
          new Date(validUntilMs - 14 * 24 * 60 * 60 * 1000).toISOString(),
        ),
      ).toEqual([14]);
      expect(
        reminders(
          consent.validUntil,
          new Date(validUntilMs - 7 * 24 * 60 * 60 * 1000).toISOString(),
        ),
      ).toEqual([14, 7]);
      expect(
        reminders(
          consent.validUntil,
          new Date(validUntilMs - 1 * 24 * 60 * 60 * 1000).toISOString(),
        ),
      ).toEqual([14, 7, 1]);
      expect(reminders(consent.validUntil, consent.validUntil)).toEqual([]);
    }
  });
});

describe("M2-06 · Synchronizacja i odnowienie (resume_bank_cursor)", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let workerPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let keyring: ReturnType<typeof createKeyring>;

  const origin = "http://localhost:3206";
  const callbackUrl = `${origin}/api/v1/banks/callback`;
  const appId = crypto.randomUUID();
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  // Dynamic mock upstream controller
  let clockMs = Date.parse("2027-03-10T10:00:00.000Z");
  let lastAuthStateSent: string | null = null;
  let nextSessionValidUntil = aisFixture.consents.days90.validUntil;
  let nextSessionAccountUid = aisFixture.accountUid;
  let nextSessionAccounts: Array<{
    readonly uid: string;
    readonly iban: string;
    readonly name: string;
    readonly currency: string;
  }> | null = null;
  let forbiddenAccountUids = new Set<string>();
  let sessionSeq = 0;
  let txPullCalls: Array<{
    readonly accountUid: string;
    readonly dateFrom: string | null;
    readonly continuationKey: string | null;
  }> = [];
  let balanceCalls = 0;

  type MockBehavior =
    | "two_page_429_then_resume"
    | "two_page_ok"
    | "single_page_ok"
    | "single_page_future_dated"
    | "expired_cursor_400_then_ok"
    | "transient_500"
    | "cursor_loop_self"
    | "cursor_loop_cycle"
    | "expired_401"
    | "expired_410"
    | "gated_slow";

  let behavior: MockBehavior = "two_page_429_then_resume";
  let page2Hit429 = false;
  let page2Hit400 = false;
  let slowGate: { promise: Promise<void>; onEntered?: () => void } | null =
    null;

  const mockFetch: EnableFetch = async (rawUrl, init) => {
    const parsed = new URL(rawUrl);
    expect(parsed.origin).toBe(ENABLE_BANKING_API_ORIGIN);

    if (init.method === "POST" && parsed.pathname === "/auth") {
      const body = JSON.parse(init.body ?? "{}") as { state: string };
      lastAuthStateSent = body.state;
      return makeJsonResponse(200, {
        url: `https://auth.enablebanking.com/ais/start?req=${crypto.randomUUID()}`,
        authorization_id: `auth-${crypto.randomUUID()}`,
      });
    }

    if (init.method === "POST" && parsed.pathname === "/sessions") {
      sessionSeq += 1;
      const sessionId = `eb-sess-sync-${sessionSeq}`;
      const accountsList = nextSessionAccounts ?? [
        {
          uid: nextSessionAccountUid,
          iban: aisFixture.iban,
          name: "eKonto osobiste",
          currency: "PLN",
        },
      ];
      return makeJsonResponse(200, {
        session_id: sessionId,
        aspsp: { name: "mBank", country: "PL" },
        psu_type: "personal",
        access: { valid_until: nextSessionValidUntil },
        accounts: accountsList.map((a) => ({
          uid: a.uid,
          account_id: { iban: a.iban },
          name: a.name,
          currency: a.currency,
          cash_account_type: "CACC",
        })),
      });
    }

    const sessionMatch = /^\/sessions\/([^/]+)$/.exec(parsed.pathname);
    if (sessionMatch) {
      if (init.method === "GET") {
        const accountsList = nextSessionAccounts ?? [
          {
            uid: nextSessionAccountUid,
            iban: aisFixture.iban,
            name: "eKonto osobiste",
            currency: "PLN",
          },
        ];
        return makeJsonResponse(200, {
          status: "AUTHORIZED",
          authorized: new Date(clockMs).toISOString(),
          psu_type: "personal",
          aspsp: { name: "mBank", country: "PL" },
          access: { valid_until: nextSessionValidUntil },
          accounts: accountsList.map((a) => a.uid),
          accounts_data: accountsList.map((a) => ({ uid: a.uid })),
        });
      }
      if (init.method === "DELETE") {
        return makeJsonResponse(200, { message: "OK" });
      }
    }

    const balMatch = /^\/accounts\/([^/]+)\/balances$/.exec(parsed.pathname);
    if (balMatch && init.method === "GET") {
      const accountUid = decodeURIComponent(balMatch[1]!);
      balanceCalls += 1;
      if (forbiddenAccountUids.has(accountUid)) {
        return makeJsonResponse(403, {
          code: "ACCESS_REVOKED",
          message: `Account ${accountUid} is not authorized in this session`,
        });
      }
      if (behavior === "expired_401") {
        return makeJsonResponse(401, {
          code: "EXPIRED_SESSION",
          message: "Session expired",
        });
      }
      if (behavior === "expired_410") {
        return makeJsonResponse(410, {
          code: "CONSENT_REVOKED",
          message: "Consent revoked at ASPSP",
        });
      }
      if (behavior === "transient_500") {
        return makeJsonResponse(500, {
          code: "UPSTREAM_UNAVAILABLE",
          message: "Temporary ASPSP outage",
        });
      }
      return makeJsonResponse(200, aisFixture.balances);
    }

    const txMatch = /^\/accounts\/([^/]+)\/transactions$/.exec(parsed.pathname);
    if (txMatch && init.method === "GET") {
      const accountUid = decodeURIComponent(txMatch[1]!);
      const dateFrom = parsed.searchParams.get("date_from");
      const continuationKey = parsed.searchParams.get("continuation_key");
      txPullCalls.push({ accountUid, dateFrom, continuationKey });

      if (forbiddenAccountUids.has(accountUid)) {
        return makeJsonResponse(403, {
          code: "ACCESS_REVOKED",
          message: `Account ${accountUid} is not authorized in this session`,
        });
      }

      if (behavior === "gated_slow" && slowGate) {
        const gate = slowGate;
        gate.onEntered?.();
        await gate.promise;
        return makeJsonResponse(200, {
          transactions: [],
          continuation_key: null,
        });
      }

      if (behavior === "transient_500") {
        return makeJsonResponse(500, {
          code: "UPSTREAM_UNAVAILABLE",
          message: "Temporary ASPSP outage",
        });
      }

      if (behavior === "expired_401") {
        return makeJsonResponse(401, {
          code: "EXPIRED_SESSION",
          message: "Session expired",
        });
      }

      if (behavior === "expired_410") {
        return makeJsonResponse(410, {
          code: "CONSENT_REVOKED",
          message: "Consent revoked at ASPSP",
        });
      }

      if (behavior === "expired_cursor_400_then_ok") {
        if (!continuationKey) {
          return makeJsonResponse(200, aisFixture.transactionsPage1);
        }
        if (continuationKey === "cursor-page-2" && !page2Hit400) {
          page2Hit400 = true;
          return makeJsonResponse(400, {
            code: "INVALID_CONTINUATION_KEY",
            message: "continuation_key expired or does not match date_from",
          });
        }
        return makeJsonResponse(200, aisFixture.transactionsPage2AfterResume);
      }

      if (behavior === "single_page_ok") {
        return makeJsonResponse(200, {
          transactions: [aisFixture.transactionsPage1.transactions[0]],
          continuation_key: null,
        });
      }

      if (behavior === "single_page_future_dated") {
        return makeJsonResponse(200, {
          transactions: [
            {
              entry_reference: "today-tx",
              transaction_id: "today-tx",
              status: "BOOK",
              booking_date: "2027-03-02",
              value_date: "2027-03-02",
              transaction_date: "2027-03-02",
              transaction_amount: { amount: "45.00", currency: "PLN" },
              credit_debit_indicator: "DBIT",
              creditor: { name: "Piekarz" },
              remittance_information: ["Zakupy dzis"],
            },
            {
              entry_reference: "future-sepa-tx",
              transaction_id: "future-sepa-tx",
              status: "BOOK",
              booking_date: "2027-03-12",
              value_date: "2027-03-12",
              transaction_date: "2027-03-02",
              transaction_amount: { amount: "120.00", currency: "PLN" },
              credit_debit_indicator: "DBIT",
              creditor: { name: "SEPA Future Standing Order" },
              remittance_information: ["Przyszle zlecenie stale"],
            },
          ],
          continuation_key: null,
        });
      }

      if (behavior === "cursor_loop_self") {
        if (!continuationKey) {
          return makeJsonResponse(200, aisFixture.transactionsLoopPages.page1);
        }
        return makeJsonResponse(
          200,
          aisFixture.transactionsLoopPages.page2Cycle,
        );
      }

      if (behavior === "cursor_loop_cycle") {
        if (!continuationKey) {
          return makeJsonResponse(200, {
            transactions: [],
            continuation_key: "cycle-a",
          });
        }
        if (continuationKey === "cycle-a") {
          return makeJsonResponse(200, {
            transactions: [],
            continuation_key: "cycle-b",
          });
        }
        return makeJsonResponse(200, {
          transactions: [],
          continuation_key: "cycle-a",
        });
      }

      if (behavior === "two_page_429_then_resume") {
        if (!continuationKey) {
          return makeJsonResponse(200, aisFixture.transactionsPage1);
        }
        if (continuationKey === "cursor-page-2" && !page2Hit429) {
          page2Hit429 = true;
          return makeJsonResponse(
            429,
            { code: "RATE_LIMIT_EXCEEDED", message: "ASPSP rate limit hit" },
            { "retry-after": "120" },
          );
        }
        return makeJsonResponse(200, aisFixture.transactionsPage2AfterResume);
      }

      if (behavior === "two_page_ok") {
        if (!continuationKey) {
          return makeJsonResponse(200, aisFixture.transactionsPage1);
        }
        return makeJsonResponse(200, aisFixture.transactionsPage2AfterResume);
      }
    }

    throw new Error(`Unexpected mock fetch: ${init.method} ${rawUrl}`);
  };

  interface TestUser {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let owner: TestUser;
  let workspaceId: Id;
  let ctxOwner: Ctx;
  let enableProvider: ReturnType<typeof createEnableProvider>;

  async function signUpVerifiedUser(name: string): Promise<TestUser> {
    const email = `sync-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `SyncPass!-${crypto.randomBytes(6).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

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
    user: TestUser,
    wsId: Id,
    keySuffix: string,
    hasBody = true,
  ) {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": wsId,
      "idempotency-key": `m206-${keySuffix}-${crypto.randomBytes(4).toString("hex")}`,
      ...(hasBody ? { "content-type": "application/json" } : {}),
    };
  }

  function readHeaders(user: TestUser, wsId: Id) {
    return {
      cookie: user.cookie,
      "x-workspace-id": wsId,
    };
  }

  async function createLocalAccount(
    name: string,
    visibility: "private" | "shared" = "private",
    actor: TestUser = owner,
  ): Promise<Id> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(actor, workspaceId, `acc-${name}`),
      payload: {
        name,
        kind: "checking",
        currency: "PLN",
        visibility,
        openingBalanceMinor: "0",
        openingBalanceOn: "2027-01-01",
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json().account.id as Id;
  }

  async function connectAndMapBank(params: {
    readonly localAccountId: Id;
    readonly accountUid?: string;
    readonly validUntil?: string;
    readonly initialWatermark?: string | null;
  }): Promise<{ readonly connectionId: Id; readonly linkId: Id }> {
    nextSessionAccountUid = params.accountUid ?? aisFixture.accountUid;
    nextSessionValidUntil =
      params.validUntil ?? aisFixture.consents.days90.validUntil;

    const connectRes = await app.inject({
      method: "POST",
      url: "/api/v1/banks/connect",
      headers: writeHeaders(owner, workspaceId, "connect"),
      payload: {
        aspspName: "mBank",
        aspspCountry: "PL",
        visibility: "private",
      },
    });
    expect(connectRes.statusCode).toBe(201);
    const state = lastAuthStateSent!;

    const cbRes = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=cb-code-${crypto.randomBytes(4).toString("hex")}&state=${encodeURIComponent(state)}`,
      headers: readHeaders(owner, workspaceId),
    });
    expect(cbRes.statusCode).toBe(200);
    const conn = cbRes.json().connection as {
      id: Id;
      accounts: Array<{ id: Id }>;
    };
    const connectionId = conn.id;
    const linkId = conn.accounts[0]!.id;

    const mapRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${connectionId}/accounts`,
      headers: writeHeaders(owner, workspaceId, "map"),
      payload: {
        mappings: [{ linkId, accountId: params.localAccountId }],
      },
    });
    expect(mapRes.statusCode).toBe(200);

    if (params.initialWatermark !== undefined && params.initialWatermark !== null) {
      await adminPool.query(
        `UPDATE public.bank_account_links
         SET watermark_date = $2::date
         WHERE id = $1::uuid`,
        [linkId, params.initialWatermark],
      );
    }

    return { connectionId, linkId };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const workerUrl = await db.createRestrictedLoginUrl(["tresorium_worker"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    workerPool = db.createPool(workerUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    enableProvider = createEnableProvider({
      appId,
      privateKeyPem: privateKey,
      redirectUrl: callbackUrl,
      fetchImpl: mockFetch,
      now: () => clockMs,
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      bankSyncProvider: enableProvider,
      bankCallbackUrl: callbackUrl,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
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

    owner = await signUpVerifiedUser("Sync Owner");
    const hh = await createHouseholdWorkspace(
      owner.userId,
      {
        name: "Sync Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = hh.workspace.id;
    ctxOwner = hh.ctx;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("resumes two-page AIS cursor across 429 Retry-After, keeps watermark untouched on failure, transitions pending->booked without duplicates, and advances watermark only at end", async () => {
    const localAccId = await createLocalAccount("mBank Resume Main");
    const old = "2027-03-01";
    const { connectionId, linkId } = await connectAndMapBank({
      localAccountId: localAccId,
      accountUid: "eb-acct-resume-1",
      initialWatermark: old,
    });

    clockMs = Date.parse("2027-03-10T10:00:00.000Z");
    txPullCalls = [];
    balanceCalls = 0;
    behavior = "two_page_429_then_resume";
    page2Hit429 = false;

    const ref: BankRef = {
      id: connectionId,
      provider: ENABLE_BANKING_PROVIDER_ID,
    };

    // Pass 1: Page 1 commits "a" (BOOK) + tracks "b" (PDNG); Page 2 hits 429 with Retry-After: 120
    await expect(
      sync(ctxOwner, ref, {
        pool: appPool,
        keyring,
        bankSyncProvider: enableProvider,
        auditDb: auditPool,
        now: () => new Date(clockMs),
      }),
    ).rejects.toBeInstanceOf(BankRateLimitError);

    // Verify 3-day overlap was applied on Page 1 (`2027-03-01` - 3 days = `2027-02-26`)
    expect(txPullCalls).toHaveLength(2);
    expect(txPullCalls[0]).toEqual({
      accountUid: "eb-acct-resume-1",
      dateFrom: "2027-02-26",
      continuationKey: null,
    });
    expect(txPullCalls[1]).toEqual({
      accountUid: "eb-acct-resume-1",
      dateFrom: "2027-02-26",
      continuationKey: "cursor-page-2",
    });
    expect(balanceCalls).toBe(1);

    // Verify ledger after Page 2 failure: ONLY "a" booked; "b" (PDNG) did NOT inflate ledger!
    const txsAfterFailure = await adminPool.query<{ source_id: string }>(
      `SELECT source_id
       FROM public.transactions
       WHERE account_id = $1::uuid AND status = 'posted'
       ORDER BY source_id ASC`,
      [localAccId],
    );
    expect(txsAfterFailure.rows.map((r) => r.source_id)).toEqual(["a"]);

    const ledgerBalAfterPage1 = await withScope(
      ctxOwner,
      (tx) => balance(tx, localAccId, "2027-03-10"),
      { pool: appPool },
    );
    expect(ledgerBalAfterPage1.minor).toBe(-4950n);

    // Verify watermark stayed strictly at `old`, cursor persisted at `cursor-page-2`, pending_count = 1
    const linkAfterFailure = await adminPool.query<{
      watermark_date: string | null;
      sync_cursor: string | null;
      pending_count: number;
      last_balance_minor: string | null;
    }>(
      `SELECT watermark_date::text AS watermark_date, sync_cursor, pending_count, last_balance_minor::text AS last_balance_minor
       FROM public.bank_account_links
       WHERE id = $1::uuid`,
      [linkId],
    );
    const checkpointAfterFailure = linkAfterFailure.rows[0]?.watermark_date;
    expect(checkpointAfterFailure).toBe(old);
    expect(linkAfterFailure.rows[0]?.sync_cursor).toBe("cursor-page-2");
    expect(linkAfterFailure.rows[0]?.pending_count).toBe(1);
    expect(linkAfterFailure.rows[0]?.last_balance_minor).toBe("245075");

    // Cooldown respected: calling sync BEFORE Retry-After expires makes 0 upstream HTTP calls!
    clockMs = Date.parse("2027-03-10T10:00:45.000Z");
    const callsBeforeCooldownCheck = txPullCalls.length;
    const skippedRes = await syncDetailed(ctxOwner, ref, {
      pool: appPool,
      keyring,
      bankSyncProvider: enableProvider,
      auditDb: auditPool,
      now: () => new Date(clockMs),
    });
    expect(skippedRes.bookedCount).toBe(0);
    expect(skippedRes.skippedReason).toBe("rate_limited");
    expect(txPullCalls.length).toBe(callsBeforeCooldownCheck);

    // Advance past Retry-After (120s) and resume -> starts directly at saved `cursor-page-2`
    clockMs = Date.parse("2027-03-10T10:02:05.000Z");
    const resumedCount = await sync(ctxOwner, ref, {
      pool: appPool,
      keyring,
      bankSyncProvider: enableProvider,
      auditDb: auditPool,
      now: () => new Date(clockMs),
    });
    expect(resumedCount).toBe(1); // ONLY "b" newly posted; repeated "a" deduplicated!

    // Upstream called ONLY for cursor-page-2 (did NOT re-fetch page 1!)
    expect(txPullCalls).toHaveLength(3);
    expect(txPullCalls[2]).toEqual({
      accountUid: "eb-acct-resume-1",
      dateFrom: "2027-02-26",
      continuationKey: "cursor-page-2",
    });

    const txsAfterResume = await adminPool.query<{ source_id: string }>(
      `SELECT source_id
       FROM public.transactions
       WHERE account_id = $1::uuid AND status = 'posted'
       ORDER BY source_id ASC`,
      [localAccId],
    );
    const bookedIds = txsAfterResume.rows.map((r) => r.source_id);
    expect(bookedIds).toEqual(["a", "b"]);

    const ledgerBalAfterResume = await withScope(
      ctxOwner,
      (tx) => balance(tx, localAccId, "2027-03-10"),
      { pool: appPool },
    );
    expect(ledgerBalAfterResume.minor).toBe(-16950n);

    // Watermark advanced ONLY now, sync_cursor cleared, pending_count = 0, last_success_at set, 6h schedule active!
    const linkAfterResume = await adminPool.query<{
      watermark_date: string | null;
      sync_cursor: string | null;
      pending_count: number;
    }>(
      `SELECT watermark_date::text AS watermark_date, sync_cursor, pending_count
       FROM public.bank_account_links
       WHERE id = $1::uuid`,
      [linkId],
    );
    expect(linkAfterResume.rows[0]?.sync_cursor).toBeNull();
    expect(linkAfterResume.rows[0]?.pending_count).toBe(0);
    expect(linkAfterResume.rows[0]?.watermark_date).toBe("2027-03-10");

    const connAfterResume = await adminPool.query<{
      status: string;
      last_success_at: Date | null;
      retry_after_at: Date | null;
      last_error_code: string | null;
      last_error: string | null;
    }>(
      `SELECT status, last_success_at, retry_after_at, last_error_code, last_error
       FROM public.bank_connections
       WHERE id = $1::uuid`,
      [connectionId],
    );
    expect(connAfterResume.rows[0]).toMatchObject({
      status: "active",
      retry_after_at: null,
      last_error_code: null,
      last_error: null,
    });
    expect(connAfterResume.rows[0]?.last_success_at).not.toBeNull();

    const schedRes = await adminPool.query<{
      interval_seconds: number;
      enabled: boolean;
    }>(
      `SELECT interval_seconds, enabled
       FROM public.job_schedules
       WHERE kind = $1::text AND resource_id = $2::uuid`,
      [BANK_SYNC_CONNECTION_JOB_KIND, connectionId],
    );
    expect(schedRes.rows).toHaveLength(1);
    expect(schedRes.rows[0]).toEqual({
      interval_seconds: BANK_SYNC_INTERVAL_SECONDS,
      enabled: true,
    });

    // Post-commit audit event recorded & hash chain verified
    const syncAudits = await adminPool.query<{ action: string; result: string }>(
      `SELECT action, result
       FROM public.audit_events
       WHERE actor_user_id = $1::uuid AND action = $2::text`,
      [owner.userId, AUDIT_ACTIONS.BANK_SYNC_RUN],
    );
    expect(syncAudits.rows.some((r) => r.result === "success")).toBe(true);
    const chain = await verifyAuditChain({ db: auditPool, keyring });
    expect(chain.ok).toBe(true);
  });

  it("recovers cleanly from a simulated process crash/restart right after Page 1 commits", async () => {
    const localAccId = await createLocalAccount("mBank Crash Restart");
    const old = "2027-03-01";
    const { connectionId, linkId } = await connectAndMapBank({
      localAccountId: localAccId,
      accountUid: "eb-acct-crash-1",
      initialWatermark: old,
    });

    clockMs = Date.parse("2027-03-10T11:00:00.000Z");
    txPullCalls = [];
    behavior = "two_page_ok";

    const ref: BankRef = {
      id: connectionId,
      provider: ENABLE_BANKING_PROVIDER_ID,
    };

    // Simulate hard process crash right after Page 1 commits
    await expect(
      sync(ctxOwner, ref, {
        pool: appPool,
        keyring,
        bankSyncProvider: enableProvider,
        auditDb: auditPool,
        now: () => new Date(clockMs),
        onAfterPageCommit: ({ pageNumber }) => {
          if (pageNumber === 1) {
            throw new Error("SIMULATED_PROCESS_CRASH");
          }
        },
      }),
    ).rejects.toThrow("SIMULATED_PROCESS_CRASH");

    // After crash: Page 1 booked row "a" is persisted, cursor saved, watermark STILL `old`
    const afterCrash = await adminPool.query<{
      watermark_date: string | null;
      sync_cursor: string | null;
    }>(
      `SELECT watermark_date::text AS watermark_date, sync_cursor
       FROM public.bank_account_links
       WHERE id = $1::uuid`,
      [linkId],
    );
    expect(afterCrash.rows[0]?.watermark_date).toBe(old);
    expect(afterCrash.rows[0]?.sync_cursor).toBe("cursor-page-2");

    // Restarted process resumes seamlessly from `cursor-page-2` without duplicating "a"
    const postedOnRestart = await sync(ctxOwner, ref, {
      pool: appPool,
      keyring,
      bankSyncProvider: enableProvider,
      auditDb: auditPool,
      now: () => new Date(clockMs),
    });
    expect(postedOnRestart).toBe(1);

    const txs = await adminPool.query<{ source_id: string }>(
      `SELECT source_id FROM public.transactions
       WHERE account_id = $1::uuid AND status = 'posted'
       ORDER BY source_id ASC`,
      [localAccId],
    );
    expect(txs.rows.map((r) => r.source_id)).toEqual(["a", "b"]);

    const afterRestart = await adminPool.query<{
      watermark_date: string | null;
      sync_cursor: string | null;
    }>(
      `SELECT watermark_date::text AS watermark_date, sync_cursor
       FROM public.bank_account_links
       WHERE id = $1::uuid`,
      [linkId],
    );
    expect(afterRestart.rows[0]?.sync_cursor).toBeNull();
    expect(afterRestart.rows[0]?.watermark_date).toBe("2027-03-10");
  });

  it("enforces per-connection single-flight lock so concurrent syncs never race", async () => {
    const localAccId = await createLocalAccount("mBank Single Flight");
    const { connectionId } = await connectAndMapBank({
      localAccountId: localAccId,
      accountUid: "eb-acct-single-flight",
    });

    clockMs = Date.parse("2027-03-10T12:00:00.000Z");
    txPullCalls = [];
    behavior = "gated_slow";

    let releaseGate!: () => void;
    let enteredResolve!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      enteredResolve = r;
    });
    slowGate = {
      promise: new Promise<void>((r) => {
        releaseGate = r;
      }),
      onEntered: () => enteredResolve(),
    };

    const ref: BankRef = {
      id: connectionId,
      provider: ENABLE_BANKING_PROVIDER_ID,
    };

    const firstPromise = syncDetailed(ctxOwner, ref, {
      pool: appPool,
      keyring,
      bankSyncProvider: enableProvider,
      now: () => new Date(clockMs),
    });

    await enteredPromise;

    // Concurrent second sync while first is in flight MUST skip with 0 upstream calls
    const secondRes = await syncDetailed(ctxOwner, ref, {
      pool: appPool,
      keyring,
      bankSyncProvider: enableProvider,
      now: () => new Date(clockMs),
    });
    expect(secondRes.skippedReason).toBe("already_running");
    expect(secondRes.bookedCount).toBe(0);
    expect(txPullCalls).toHaveLength(1);

    releaseGate();
    slowGate = null;
    const firstRes = await firstPromise;
    expect(firstRes.skippedReason).toBeNull();
    expect(txPullCalls).toHaveLength(1);
  });

  it("aborts immediately with SYNC_CURSOR_LOOP on self-loop and multi-page cursor cycle without advancing watermark", async () => {
    for (const loopMode of ["cursor_loop_self", "cursor_loop_cycle"] as const) {
      const localAccId = await createLocalAccount(`mBank ${loopMode}`);
      const old = "2027-03-01";
      const { connectionId, linkId } = await connectAndMapBank({
        localAccountId: localAccId,
        accountUid: `eb-acct-${loopMode}`,
        initialWatermark: old,
      });

      clockMs = Date.parse("2027-03-10T13:00:00.000Z");
      txPullCalls = [];
      behavior = loopMode;

      await expect(
        sync(
          ctxOwner,
          { id: connectionId, provider: ENABLE_BANKING_PROVIDER_ID },
          {
            pool: appPool,
            keyring,
            bankSyncProvider: enableProvider,
            now: () => new Date(clockMs),
          },
        ),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(SyncCursorLoopError);
        expect((err as SyncCursorLoopError).code).toBe("SYNC_CURSOR_LOOP");
        return true;
      });

      const linkRow = await adminPool.query<{
        watermark_date: string | null;
      }>(
        "SELECT watermark_date::text AS watermark_date FROM public.bank_account_links WHERE id = $1::uuid",
        [linkId],
      );
      expect(linkRow.rows[0]?.watermark_date).toBe(old);

      const connRow = await adminPool.query<{
        status: string;
        last_error_code: string | null;
      }>(
        "SELECT status, last_error_code FROM public.bank_connections WHERE id = $1::uuid",
        [connectionId],
      );
      expect(connRow.rows[0]).toEqual({
        status: "error",
        last_error_code: "SYNC_CURSOR_LOOP",
      });
    }
  });

  it("halts syncing and disables 6h schedule when consent expires by valid_until, upstream 401/410, or revocation", async () => {
    // Case A: valid_until <= now -> 0 upstream calls, transitions to expired, disables schedule
    const accA = await createLocalAccount("mBank Expired Local");
    const { connectionId: connA } = await connectAndMapBank({
      localAccountId: accA,
      accountUid: "eb-acct-exp-local",
      validUntil: "2027-03-10T09:00:00.000Z",
    });

    clockMs = Date.parse("2027-03-10T14:00:00.000Z");
    txPullCalls = [];
    behavior = "two_page_ok";

    const resA = await syncDetailed(
      ctxOwner,
      { id: connA, provider: ENABLE_BANKING_PROVIDER_ID },
      {
        pool: appPool,
        keyring,
        bankSyncProvider: enableProvider,
        now: () => new Date(clockMs),
      },
    );
    expect(resA.skippedReason).toBe("expired");
    expect(resA.bookedCount).toBe(0);
    expect(txPullCalls).toHaveLength(0);

    const connARow = await adminPool.query<{
      status: string;
      next_sync_at: Date | null;
    }>(
      "SELECT status, next_sync_at FROM public.bank_connections WHERE id = $1::uuid",
      [connA],
    );
    expect(connARow.rows[0]).toEqual({ status: "expired", next_sync_at: null });

    const schedA = await adminPool.query<{ enabled: boolean }>(
      "SELECT enabled FROM public.job_schedules WHERE kind = $1::text AND resource_id = $2::uuid",
      [BANK_SYNC_CONNECTION_JOB_KIND, connA],
    );
    expect(schedA.rows.every((r) => r.enabled === false)).toBe(true);

    // Case B: Upstream 401/410 -> marks expired, disables schedule, subsequent sync makes 0 upstream calls
    const accB = await createLocalAccount("mBank Expired 410");
    const { connectionId: connB } = await connectAndMapBank({
      localAccountId: accB,
      accountUid: "eb-acct-exp-410",
      validUntil: aisFixture.consents.days180.validUntil,
    });

    txPullCalls = [];
    behavior = "expired_410";

    await expect(
      sync(
        ctxOwner,
        { id: connB, provider: ENABLE_BANKING_PROVIDER_ID },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: enableProvider,
          now: () => new Date(clockMs),
        },
      ),
    ).rejects.toBeInstanceOf(BankConsentExpiredError);

    expect(txPullCalls).toHaveLength(1);

    const connBRow = await adminPool.query<{
      status: string;
      next_sync_at: Date | null;
    }>(
      "SELECT status, next_sync_at FROM public.bank_connections WHERE id = $1::uuid",
      [connB],
    );
    expect(connBRow.rows[0]).toEqual({ status: "expired", next_sync_at: null });

    // Subsequent sync makes 0 upstream calls!
    const followUpB = await syncDetailed(
      ctxOwner,
      { id: connB, provider: ENABLE_BANKING_PROVIDER_ID },
      {
        pool: appPool,
        keyring,
        bankSyncProvider: enableProvider,
        now: () => new Date(clockMs),
      },
    );
    expect(followUpB.skippedReason).toBe("expired");
    expect(txPullCalls).toHaveLength(1);
  });

  it("persists consent reminder windows [14, 7, 1] strictly once per consent in DB for both 90-day and 180-day consents", async () => {
    for (const consent of [
      aisFixture.consents.days90,
      aisFixture.consents.days180,
    ]) {
      const acc = await createLocalAccount(`mBank Rem ${consent.days}d`);
      const { connectionId } = await connectAndMapBank({
        localAccountId: acc,
        accountUid: `eb-acct-rem-${consent.days}d`,
        validUntil: consent.validUntil,
      });

      const validUntilMs = Date.parse(consent.validUntil);
      behavior = "two_page_ok";
      const allEmitted: number[] = [];

      for (const daysBefore of [20, 14, 14, 10, 7, 7, 3, 1, 1]) {
        clockMs = validUntilMs - daysBefore * 24 * 60 * 60 * 1000;
        const res = await syncDetailed(
          ctxOwner,
          { id: connectionId, provider: ENABLE_BANKING_PROVIDER_ID },
          {
            pool: appPool,
            keyring,
            bankSyncProvider: enableProvider,
            now: () => new Date(clockMs),
          },
        );
        allEmitted.push(...res.remindersEmitted);
      }

      expect(allEmitted).toEqual([14, 7, 1]);

      const dbSent = await adminPool.query<{ reminder_windows_sent: number[] }>(
        "SELECT reminder_windows_sent FROM public.bank_connections WHERE id = $1::uuid",
        [connectionId],
      );
      expect(dbSent.rows[0]?.reminder_windows_sent).toEqual([14, 7, 1]);
    }
  });

  it("supports HTTP manual sync, reconnect with mandatory explicit account-mapping confirmation, zero duplicate accounts, and M2-04 worker execution", async () => {
    const localAccId = await createLocalAccount("mBank Reconnect Flow");
    const { connectionId, linkId } = await connectAndMapBank({
      localAccountId: localAccId,
      accountUid: "eb-acct-reconnect-1",
      validUntil: aisFixture.consents.days90.validUntil,
      initialWatermark: "2027-03-01",
    });

    clockMs = Date.parse("2027-03-10T15:00:00.000Z");
    txPullCalls = [];
    behavior = "two_page_ok";

    // 1. Manual sync via HTTP POST /api/v1/banks/connections/:id/sync
    const manualSyncKey = `sync-manual-${crypto.randomBytes(4).toString("hex")}`;
    const manualSyncRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${connectionId}/sync`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": manualSyncKey,
      },
    });
    expect(manualSyncRes.statusCode).toBe(200);
    expect(manualSyncRes.json()).toMatchObject({
      bookedCount: 2,
      pendingCount: 0,
      skippedReason: null,
      connection: {
        id: connectionId,
        status: "active",
      },
    });

    // Idempotent replay with same key makes 0 extra upstream pulls
    const pullsBeforeReplay = txPullCalls.length;
    const replayRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${connectionId}/sync`,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": manualSyncKey,
      },
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.headers["idempotency-replayed"]).toBe("true");
    expect(txPullCalls.length).toBe(pullsBeforeReplay);

    // 2. Mark connection expired (e.g., consent expired) -> Reconnect flow!
    await adminPool.query(
      `UPDATE public.bank_connections
       SET status = 'expired',
           next_sync_at = NULL,
           reminder_windows_sent = ARRAY[14, 7, 1]::integer[]
       WHERE id = $1::uuid`,
      [connectionId],
    );

    const reconnectRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${connectionId}/reconnect`,
      headers: writeHeaders(owner, workspaceId, "reconnect-start"),
      payload: { validDays: 180 },
    });
    expect(reconnectRes.statusCode).toBe(201);
    expect(reconnectRes.json()).toMatchObject({
      connectionId,
      aspspName: "mBank",
      aspspCountry: "PL",
      visibility: "private",
    });
    const reconnectState = lastAuthStateSent!;

    // Complete reconnect callback with new 180-day valid_until
    nextSessionAccountUid = "eb-acct-reconnect-1";
    nextSessionValidUntil = aisFixture.consents.days180.validUntil;
    const reconnectCbRes = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=reconnect-code-1&state=${encodeURIComponent(reconnectState)}`,
      headers: readHeaders(owner, workspaceId),
    });
    expect(reconnectCbRes.statusCode).toBe(200);
    expect(reconnectCbRes.json().connection).toMatchObject({
      id: connectionId,
      status: "active",
      validUntil: aisFixture.consents.days180.validUntil,
      needsMappingConfirmation: true,
      reminderWindowsSent: [],
      nextSyncAt: null,
    });
    // Zero duplicate links or duplicate local accounts!
    expect(reconnectCbRes.json().connection.accounts).toHaveLength(1);
    expect(reconnectCbRes.json().connection.accounts[0].id).toBe(linkId);
    expect(reconnectCbRes.json().connection.accounts[0].accountId).toBe(
      localAccId,
    );

    // 3. Before explicit mapping confirmation, sync MUST NOT call upstream!
    const pullsBeforeConfirm = txPullCalls.length;
    const preConfirmSync = await syncDetailed(
      ctxOwner,
      { id: connectionId, provider: ENABLE_BANKING_PROVIDER_ID },
      {
        pool: appPool,
        keyring,
        bankSyncProvider: enableProvider,
        now: () => new Date(clockMs),
      },
    );
    expect(preConfirmSync.skippedReason).toBe("mapping_confirmation_required");
    expect(txPullCalls.length).toBe(pullsBeforeConfirm);

    // 4. Explicitly confirm account mapping -> clears confirmation gate & resumes 6h schedule
    const confirmMapRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${connectionId}/accounts`,
      headers: writeHeaders(owner, workspaceId, "reconnect-confirm-map"),
      payload: {
        mappings: [{ linkId, accountId: localAccId }],
      },
    });
    expect(confirmMapRes.statusCode).toBe(200);
    expect(confirmMapRes.json().connection).toMatchObject({
      id: connectionId,
      status: "active",
      needsMappingConfirmation: false,
    });
    expect(confirmMapRes.json().connection.nextSyncAt).not.toBeNull();

    // 5. Execute scheduled M2-04 background worker job (`banks.sync_connection`) via `runJobWithResult`
    const jobRecord = await enqueueJob(
      BANK_SYNC_CONNECTION_JOB_KIND,
      connectionId,
      "manual-worker-verify",
      {
        ctx: ctxOwner,
        pool: appPool,
        visibility: "private",
        moduleKey: null,
        runtime: null,
      },
    );
    const workerOutcome = await runJobWithResult(jobRecord.id, {
      pool: workerPool,
      bootstrapDb: bootstrapPool,
    });
    expect(workerOutcome.outcome).toBe("completed");
    expect(txPullCalls.length).toBeGreaterThan(pullsBeforeConfirm);

    // Existing transaction history preserved with ZERO duplicates!
    const finalTxs = await adminPool.query<{ source_id: string }>(
      `SELECT source_id FROM public.transactions
       WHERE account_id = $1::uuid AND status = 'posted'
       ORDER BY source_id ASC`,
      [localAccId],
    );
    expect(finalTxs.rows.map((r) => r.source_id)).toEqual(["a", "b"]);
  });

  it("deletes obsolete bank_account_links on reconnect for both rotated remote_account_uid and deselected accounts without bricking the new consent", async () => {
    const localAccA = await createLocalAccount("mBank Rotated A");
    const localAccB = await createLocalAccount("mBank Deselected B");

    nextSessionValidUntil = aisFixture.consents.days90.validUntil;
    nextSessionAccounts = [
      {
        uid: "eb-acct-old-1",
        iban: "PL61109010140000071219811111",
        name: "Konto A",
        currency: "PLN",
      },
      {
        uid: "eb-acct-old-2",
        iban: "PL61109010140000071219822222",
        name: "Konto B",
        currency: "PLN",
      },
    ];

    try {
      const connectRes = await app.inject({
        method: "POST",
        url: "/api/v1/banks/connect",
        headers: writeHeaders(owner, workspaceId, "connect-rot"),
        payload: {
          aspspName: "mBank",
          aspspCountry: "PL",
          visibility: "private",
        },
      });
      expect(connectRes.statusCode).toBe(201);

      const cbRes = await app.inject({
        method: "GET",
        url: `/api/v1/banks/callback?code=rot-init&state=${encodeURIComponent(lastAuthStateSent!)}`,
        headers: readHeaders(owner, workspaceId),
      });
      expect(cbRes.statusCode).toBe(200);
      const initConn = cbRes.json().connection as {
        id: Id;
        accounts: Array<{ id: Id; remoteAccountUid: string }>;
      };
      expect(initConn.accounts).toHaveLength(2);
      const linkOld1 = initConn.accounts.find(
        (a) => a.remoteAccountUid === "eb-acct-old-1",
      )!;
      const linkOld2 = initConn.accounts.find(
        (a) => a.remoteAccountUid === "eb-acct-old-2",
      )!;

      // Map both accounts & seed watermark on account A
      const mapInitRes = await app.inject({
        method: "POST",
        url: `/api/v1/banks/connections/${initConn.id}/accounts`,
        headers: writeHeaders(owner, workspaceId, "map-rot-init"),
        payload: {
          mappings: [
            { linkId: linkOld1.id, accountId: localAccA },
            { linkId: linkOld2.id, accountId: localAccB },
          ],
        },
      });
      expect(mapInitRes.statusCode).toBe(200);

      // Seed an existing transaction on localAccB to verify history stays intact
      clockMs = Date.parse("2027-03-10T10:00:00.000Z");
      behavior = "single_page_ok";
      txPullCalls = [];
      const initialBooked = await sync(
        ctxOwner,
        { id: initConn.id, provider: ENABLE_BANKING_PROVIDER_ID },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: enableProvider,
          now: () => new Date(clockMs),
        },
      );
      expect(initialBooked).toBe(2); // "a" booked on localAccA and localAccB

      // Reset watermark on linkOld1 to verify rotated UID carries watermark cleanly
      await adminPool.query(
        `UPDATE public.bank_account_links
         SET watermark_date = '2027-02-25'::date
         WHERE id = $1::uuid`,
        [linkOld1.id],
      );

      // Reconnect: bank rotates UID for Konto A (same IBAN) AND user deselected Konto B!
      const reconnectStartRes = await app.inject({
        method: "POST",
        url: `/api/v1/banks/connections/${initConn.id}/reconnect`,
        headers: writeHeaders(owner, workspaceId, "reconnect-rot"),
        payload: { validDays: 180 },
      });
      expect(reconnectStartRes.statusCode).toBe(201);

      nextSessionValidUntil = aisFixture.consents.days180.validUntil;
      nextSessionAccounts = [
        {
          uid: "eb-acct-rotated-1",
          iban: "PL61109010140000071219811111",
          name: "Konto A (Nowe)",
          currency: "PLN",
        },
      ];
      forbiddenAccountUids = new Set(["eb-acct-old-1", "eb-acct-old-2"]);

      const reconnectCbRes = await app.inject({
        method: "GET",
        url: `/api/v1/banks/callback?code=rot-cb&state=${encodeURIComponent(lastAuthStateSent!)}`,
        headers: readHeaders(owner, workspaceId),
      });
      expect(reconnectCbRes.statusCode).toBe(200);
      const reconnected = reconnectCbRes.json().connection as {
        id: Id;
        needsMappingConfirmation: boolean;
        accounts: Array<{
          id: Id;
          remoteAccountUid: string;
          accountId: Id | null;
          watermarkDate: string | null;
          active: boolean;
        }>;
      };

      // Strictly 1 link (zero duplicates from rotated UID, zero deselected links)!
      expect(reconnected.needsMappingConfirmation).toBe(true);
      expect(reconnected.accounts).toHaveLength(1);
      expect(reconnected.accounts[0]).toMatchObject({
        remoteAccountUid: "eb-acct-rotated-1",
        accountId: localAccA,
        watermarkDate: "2027-02-25",
        active: false,
      });

      const dbLinks = await adminPool.query<{ remote_account_uid: string }>(
        `SELECT remote_account_uid FROM public.bank_account_links
         WHERE bank_connection_id = $1::uuid`,
        [initConn.id],
      );
      expect(dbLinks.rows.map((r) => r.remote_account_uid)).toEqual([
        "eb-acct-rotated-1",
      ]);

      // User confirms mapping exactly as Banks.tsx submits conn.accounts
      const confirmRes = await app.inject({
        method: "POST",
        url: `/api/v1/banks/connections/${initConn.id}/accounts`,
        headers: writeHeaders(owner, workspaceId, "confirm-rot"),
        payload: {
          mappings: reconnected.accounts.map((l) => ({
            linkId: l.id,
            accountId: l.accountId,
          })),
        },
      });
      expect(confirmRes.statusCode).toBe(200);

      // Sync ONLY queries eb-acct-rotated-1 (NEVER touches forbidden deselected UIDs!)
      txPullCalls = [];
      behavior = "two_page_ok";
      const syncAfterRes = await app.inject({
        method: "POST",
        url: `/api/v1/banks/connections/${initConn.id}/sync`,
        headers: writeHeaders(owner, workspaceId, "sync-after-rot", false),
      });
      expect(syncAfterRes.statusCode).toBe(200);
      expect(syncAfterRes.json().connection.status).toBe("active");
      expect(new Set(txPullCalls.map((c) => c.accountUid))).toEqual(
        new Set(["eb-acct-rotated-1"]),
      );

      // Deselected localAccB history remains 100% preserved!
      const accBTxs = await adminPool.query<{ source_id: string }>(
        `SELECT source_id FROM public.transactions
         WHERE account_id = $1::uuid AND status = 'posted'`,
        [localAccB],
      );
      expect(accBTxs.rows.map((r) => r.source_id)).toEqual(["a"]);
    } finally {
      nextSessionAccounts = null;
      forbiddenAccountUids = new Set();
    }
  });

  it("allows a household member to confirm mappings, sync, and disconnect a shared connection with an owner-owned schedule without 42501 RLS errors", async () => {
    const member = await signUpVerifiedUser("Household Member");
    const inviteToken = await invite(ctxOwner, member.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(member.userId, inviteToken, {
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      authPool,
    });

    const sharedLocalAcc = await createLocalAccount(
      "Shared Household mBank",
      "shared",
      owner,
    );

    nextSessionAccounts = null;
    nextSessionAccountUid = "eb-acct-shared-hh-1";
    nextSessionValidUntil = aisFixture.consents.days90.validUntil;

    // 1. Owner creates shared connection & maps account -> creates owner-owned `sync_6h` schedule
    const connectRes = await app.inject({
      method: "POST",
      url: "/api/v1/banks/connect",
      headers: writeHeaders(owner, workspaceId, "shared-connect"),
      payload: {
        aspspName: "mBank",
        aspspCountry: "PL",
        visibility: "shared",
      },
    });
    expect(connectRes.statusCode).toBe(201);

    const cbRes = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=shared-init&state=${encodeURIComponent(lastAuthStateSent!)}`,
      headers: readHeaders(owner, workspaceId),
    });
    expect(cbRes.statusCode).toBe(200);
    const sharedConn = cbRes.json().connection as {
      id: Id;
      accounts: Array<{ id: Id }>;
    };
    const sharedLinkId = sharedConn.accounts[0]!.id;

    const ownerMapRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${sharedConn.id}/accounts`,
      headers: writeHeaders(owner, workspaceId, "shared-owner-map"),
      payload: {
        mappings: [{ linkId: sharedLinkId, accountId: sharedLocalAcc }],
      },
    });
    expect(ownerMapRes.statusCode).toBe(200);

    // 2. Owner reconnects -> owner's `sync_6h` schedule becomes disabled (`enabled = false`)
    const ownerReconnectRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${sharedConn.id}/reconnect`,
      headers: writeHeaders(owner, workspaceId, "shared-owner-reconnect"),
      payload: { validDays: 180 },
    });
    expect(ownerReconnectRes.statusCode).toBe(201);
    nextSessionValidUntil = aisFixture.consents.days180.validUntil;
    const ownerReconnectCb = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=shared-reconn&state=${encodeURIComponent(lastAuthStateSent!)}`,
      headers: readHeaders(owner, workspaceId),
    });
    expect(ownerReconnectCb.statusCode).toBe(200);

    // Confirm owner's schedule row exists and is currently disabled
    const disabledSched = await adminPool.query<{
      actor_user_id: string;
      enabled: boolean;
    }>(
      `SELECT actor_user_id, enabled FROM public.job_schedules
       WHERE kind = $1::text AND resource_id = $2::uuid`,
      [BANK_SYNC_CONNECTION_JOB_KIND, sharedConn.id],
    );
    expect(disabledSched.rows).toEqual([
      { actor_user_id: owner.userId, enabled: false },
    ]);

    // 3. Member confirms mappings on shared connection -> MUST succeed with 200 (0 `42501`!)
    const memberConfirmRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${sharedConn.id}/accounts`,
      headers: writeHeaders(member, workspaceId, "shared-member-confirm"),
      payload: {
        mappings: [{ linkId: sharedLinkId, accountId: sharedLocalAcc }],
      },
    });
    expect(memberConfirmRes.statusCode).toBe(200);
    expect(memberConfirmRes.json().connection.needsMappingConfirmation).toBe(
      false,
    );

    const afterMemberConfirmSched = await adminPool.query<{
      schedule_key: string;
      actor_user_id: string;
      enabled: boolean;
    }>(
      `SELECT schedule_key, actor_user_id, enabled FROM public.job_schedules
       WHERE kind = $1::text AND resource_id = $2::uuid
       ORDER BY schedule_key ASC`,
      [BANK_SYNC_CONNECTION_JOB_KIND, sharedConn.id],
    );
    expect(
      afterMemberConfirmSched.rows.filter((r) => r.enabled),
    ).toHaveLength(1);
    expect(
      afterMemberConfirmSched.rows.find((r) => r.enabled)?.actor_user_id,
    ).toBe(member.userId);

    // 4. Member triggers manual sync -> MUST succeed with 200 (0 `42501`!)
    clockMs = Date.parse("2027-03-10T16:00:00.000Z");
    txPullCalls = [];
    behavior = "single_page_ok";
    const memberSyncRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${sharedConn.id}/sync`,
      headers: writeHeaders(member, workspaceId, "shared-member-sync", false),
    });
    expect(memberSyncRes.statusCode).toBe(200);
    expect(memberSyncRes.json().bookedCount).toBe(1);

    // 4b. SECOND CYCLE — Owner syncs (deletes `sync_6h:<member>` instead of hijacking it!)
    //     and then Owner reconnects AGAIN, followed by Member confirming & syncing AGAIN -> 200!
    const ownerSyncCycle2 = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${sharedConn.id}/sync`,
      headers: writeHeaders(owner, workspaceId, "shared-owner-sync-c2", false),
    });
    expect(ownerSyncCycle2.statusCode).toBe(200);

    const afterOwnerSyncSched = await adminPool.query<{
      schedule_key: string;
      actor_user_id: string;
      enabled: boolean;
    }>(
      `SELECT schedule_key, actor_user_id, enabled FROM public.job_schedules
       WHERE kind = $1::text AND resource_id = $2::uuid
       ORDER BY schedule_key ASC`,
      [BANK_SYNC_CONNECTION_JOB_KIND, sharedConn.id],
    );
    expect(afterOwnerSyncSched.rows).toEqual([
      { schedule_key: "sync_6h", actor_user_id: owner.userId, enabled: true },
    ]);

    // Owner reconnects a second time -> disables `sync_6h`, zero hijacked `sync_6h:<member>` rows!
    const ownerReconnect2 = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${sharedConn.id}/reconnect`,
      headers: writeHeaders(owner, workspaceId, "shared-owner-reconnect-c2"),
      payload: { validDays: 180 },
    });
    expect(ownerReconnect2.statusCode).toBe(201);
    const ownerReconnectCb2 = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=shared-reconn-c2&state=${encodeURIComponent(lastAuthStateSent!)}`,
      headers: readHeaders(owner, workspaceId),
    });
    expect(ownerReconnectCb2.statusCode).toBe(200);

    // Member confirms & syncs again on second cycle -> MUST succeed with 200 (0 `42501`!)
    const memberConfirmCycle2 = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${sharedConn.id}/accounts`,
      headers: writeHeaders(member, workspaceId, "shared-member-confirm-c2"),
      payload: {
        mappings: [{ linkId: sharedLinkId, accountId: sharedLocalAcc }],
      },
    });
    expect(memberConfirmCycle2.statusCode).toBe(200);
    expect(memberConfirmCycle2.json().connection.needsMappingConfirmation).toBe(
      false,
    );

    const memberSyncCycle2 = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${sharedConn.id}/sync`,
      headers: writeHeaders(member, workspaceId, "shared-member-sync-c2", false),
    });
    expect(memberSyncCycle2.statusCode).toBe(200);

    // 4c. CROSS-ACTOR WORKER-DISABLED ROW — Member B's worker disables `sync_6h:<member>`
    //     (re-binding its actor_user_id to Member B via `rls_update_worker`), then original
    //     `member` confirms mappings & syncs -> MUST pick a non-colliding key & succeed 200!
    const memberB = await signUpVerifiedUser("Household Member B");
    const inviteTokenB = await invite(ctxOwner, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, inviteTokenB, {
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      authPool,
    });
    const ctxMemberB: Ctx = {
      workspace_id: workspaceId,
      user_id: memberB.userId,
      role: "member",
    };

    // Put connection into mapping-confirmation-required via memberB reconnect
    // (leaves `sync_6h:<member>` still enabled because memberB cannot mutate member's row on app role)
    const memberBReconn = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${sharedConn.id}/reconnect`,
      headers: writeHeaders(memberB, workspaceId, "shared-memberB-reconn"),
      payload: { validDays: 180 },
    });
    expect(memberBReconn.statusCode).toBe(201);
    const memberBReconnCb = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=shared-reconn-b&state=${encodeURIComponent(lastAuthStateSent!)}`,
      headers: readHeaders(memberB, workspaceId),
    });
    expect(memberBReconnCb.statusCode).toBe(200);

    // Worker executing under memberB runs Phase 1 -> disables `sync_6h:<member>` with actor_user_id = memberB!
    const memberBWorkerJob = await enqueueJob(
      BANK_SYNC_CONNECTION_JOB_KIND,
      sharedConn.id,
      "memberB-disable-cross-actor",
      {
        ctx: ctxMemberB,
        pool: appPool,
        visibility: "shared",
        moduleKey: null,
        runtime: null,
      },
    );
    const memberBWorkerOutcome = await runJobWithResult(memberBWorkerJob.id, {
      pool: workerPool,
      bootstrapDb: bootstrapPool,
    });
    expect(memberBWorkerOutcome.outcome).toBe("completed");

    // Verify `sync_6h:<member>` is now disabled AND owned by memberB (cross-actor collision trap!)
    const hijackedCheck = await adminPool.query<{
      schedule_key: string;
      actor_user_id: string;
      enabled: boolean;
    }>(
      `SELECT schedule_key, actor_user_id, enabled FROM public.job_schedules
       WHERE kind = $1::text AND resource_id = $2::uuid
       ORDER BY schedule_key ASC`,
      [BANK_SYNC_CONNECTION_JOB_KIND, sharedConn.id],
    );
    expect(
      hijackedCheck.rows.some(
        (r) =>
          r.schedule_key === `sync_6h:${member.userId}` &&
          r.actor_user_id === memberB.userId &&
          r.enabled === false,
      ),
    ).toBe(true);

    // Original `member` confirms mappings & syncs -> MUST pick a non-colliding key & succeed 200 (0 `42501`!)
    const memberConfirmAfterWorkerHijack = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${sharedConn.id}/accounts`,
      headers: writeHeaders(member, workspaceId, "shared-member-confirm-c3"),
      payload: {
        mappings: [{ linkId: sharedLinkId, accountId: sharedLocalAcc }],
      },
    });
    expect(memberConfirmAfterWorkerHijack.statusCode).toBe(200);
    expect(
      memberConfirmAfterWorkerHijack.json().connection.needsMappingConfirmation,
    ).toBe(false);

    const memberSyncAfterWorkerHijack = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${sharedConn.id}/sync`,
      headers: writeHeaders(member, workspaceId, "shared-member-sync-c3", false),
    });
    expect(memberSyncAfterWorkerHijack.statusCode).toBe(200);

    // 5. Member disconnects shared connection -> MUST succeed with 200 and remove/disable member's schedule
    const memberDisconnectRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/banks/connections/${sharedConn.id}`,
      headers: writeHeaders(member, workspaceId, "shared-member-del", false),
    });
    expect(memberDisconnectRes.statusCode).toBe(200);
    expect(memberDisconnectRes.json().connection.status).toBe("revoked");

    const afterMemberDisconnectSched = await adminPool.query<{
      enabled: boolean;
    }>(
      `SELECT enabled FROM public.job_schedules
       WHERE kind = $1::text AND resource_id = $2::uuid`,
      [BANK_SYNC_CONNECTION_JOB_KIND, sharedConn.id],
    );
    expect(afterMemberDisconnectSched.rows.every((r) => !r.enabled)).toBe(true);

    // 6. Symmetric case: Owner creates & enables `sync_6h`, Member disconnects directly,
    //    and next worker tick disables owner's stale `sync_6h` with 0 upstream calls!
    nextSessionAccountUid = "eb-acct-shared-hh-2";
    nextSessionValidUntil = aisFixture.consents.days90.validUntil;
    const connectRes2 = await app.inject({
      method: "POST",
      url: "/api/v1/banks/connect",
      headers: writeHeaders(owner, workspaceId, "shared-connect-2"),
      payload: {
        aspspName: "mBank",
        aspspCountry: "PL",
        visibility: "shared",
      },
    });
    expect(connectRes2.statusCode).toBe(201);
    const cbRes2 = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=shared-init-2&state=${encodeURIComponent(lastAuthStateSent!)}`,
      headers: readHeaders(owner, workspaceId),
    });
    expect(cbRes2.statusCode).toBe(200);
    const sharedConn2 = cbRes2.json().connection as {
      id: Id;
      accounts: Array<{ id: Id }>;
    };
    const ownerMap2 = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${sharedConn2.id}/accounts`,
      headers: writeHeaders(owner, workspaceId, "shared-owner-map-2"),
      payload: {
        mappings: [
          { linkId: sharedConn2.accounts[0]!.id, accountId: sharedLocalAcc },
        ],
      },
    });
    expect(ownerMap2.statusCode).toBe(200);

    // Member disconnects while owner's schedule is still enabled -> 200 OK (no 42501!)
    const memberDel2 = await app.inject({
      method: "DELETE",
      url: `/api/v1/banks/connections/${sharedConn2.id}`,
      headers: writeHeaders(member, workspaceId, "shared-member-del-2", false),
    });
    expect(memberDel2.statusCode).toBe(200);
    expect(memberDel2.json().connection.status).toBe("revoked");

    // Make owner's schedule due now and tick + run worker -> disables owner schedule with 0 upstream pulls!
    await adminPool.query(
      `UPDATE public.job_schedules
       SET next_run_at = now() - interval '1 minute'
       WHERE kind = $1::text AND resource_id = $2::uuid`,
      [BANK_SYNC_CONNECTION_JOB_KIND, sharedConn2.id],
    );
    const tickedJobIds = await tickSchedules({
      pool: workerPool,
      bootstrapDb: bootstrapPool,
    });
    txPullCalls = [];
    for (const jid of tickedJobIds) {
      await runJobWithResult(jid, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
    }
    expect(txPullCalls).toHaveLength(0);

    const finalSched2 = await adminPool.query<{ enabled: boolean }>(
      `SELECT enabled FROM public.job_schedules
       WHERE kind = $1::text AND resource_id = $2::uuid`,
      [BANK_SYNC_CONNECTION_JOB_KIND, sharedConn2.id],
    );
    expect(finalSched2.rows.every((r) => !r.enabled)).toBe(true);
  });

  it("resets a rejected 400 continuation_key without advancing watermark so the next sync recovers cleanly", async () => {
    const localAccId = await createLocalAccount("mBank Expired Cursor 400");
    const oldWatermark = "2027-02-20";
    const { connectionId, linkId } = await connectAndMapBank({
      localAccountId: localAccId,
      accountUid: "eb-acct-cursor-400",
      initialWatermark: oldWatermark,
    });

    clockMs = Date.parse("2027-03-10T10:00:00.000Z");
    txPullCalls = [];
    behavior = "expired_cursor_400_then_ok";
    page2Hit400 = false;

    await expect(
      sync(
        ctxOwner,
        { id: connectionId, provider: ENABLE_BANKING_PROVIDER_ID },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: enableProvider,
          now: () => new Date(clockMs),
        },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(EnableBankingHttpError);
      expect((err as EnableBankingHttpError).upstreamStatus).toBe(400);
      return true;
    });

    // Cursor MUST be cleared so next sync is not wedged, while watermark stays at oldWatermark!
    const after400Link = await adminPool.query<{
      sync_cursor: string | null;
      watermark_date: string | null;
    }>(
      `SELECT sync_cursor, watermark_date::text AS watermark_date
       FROM public.bank_account_links WHERE id = $1::uuid`,
      [linkId],
    );
    expect(after400Link.rows[0]).toEqual({
      sync_cursor: null,
      watermark_date: oldWatermark,
    });

    // Subsequent sync restarts from cursor=null (3-day overlap 2027-02-17) and recovers cleanly!
    txPullCalls = [];
    const recoveredBooked = await sync(
      ctxOwner,
      { id: connectionId, provider: ENABLE_BANKING_PROVIDER_ID },
      {
        pool: appPool,
        keyring,
        bankSyncProvider: enableProvider,
        now: () => new Date(clockMs),
      },
    );
    expect(recoveredBooked).toBe(1); // "a" was already booked on page 1; "b" is newly booked
    expect(txPullCalls[0]?.continuationKey).toBeNull();
    expect(txPullCalls[0]?.dateFrom).toBe("2027-02-17");

    const finalConn = await adminPool.query<{ status: string }>(
      "SELECT status FROM public.bank_connections WHERE id = $1::uuid",
      [connectionId],
    );
    expect(finalConn.rows[0]?.status).toBe("active");

    const txs = await adminPool.query<{ source_id: string }>(
      `SELECT source_id FROM public.transactions
       WHERE account_id = $1::uuid AND status = 'posted'
       ORDER BY source_id ASC`,
      [localAccId],
    );
    expect(txs.rows.map((r) => r.source_id)).toEqual(["a", "b"]);
  });

  it("prevents an in-flight sync Phase 3 from clearing post-reconnect ACCOUNT_MAPPING_CONFIRMATION_REQUIRED", async () => {
    const localAccId = await createLocalAccount("mBank Concurrent Reconnect");
    const { connectionId } = await connectAndMapBank({
      localAccountId: localAccId,
      accountUid: "eb-acct-race-reconn",
      validUntil: aisFixture.consents.days90.validUntil,
    });

    clockMs = Date.parse("2027-03-10T11:00:00.000Z");
    txPullCalls = [];
    behavior = "single_page_ok";

    const result = await syncDetailed(
      ctxOwner,
      { id: connectionId, provider: ENABLE_BANKING_PROVIDER_ID },
      {
        pool: appPool,
        keyring,
        bankSyncProvider: enableProvider,
        now: () => new Date(clockMs),
        // Simulate concurrent reconnect completing AFTER page commit, RIGHT BEFORE Phase 3!
        onAfterPageCommit: async () => {
          const reconRes = await app.inject({
            method: "POST",
            url: `/api/v1/banks/connections/${connectionId}/reconnect`,
            headers: writeHeaders(owner, workspaceId, "race-reconn-start"),
            payload: { validDays: 180 },
          });
          expect(reconRes.statusCode).toBe(201);
          nextSessionAccountUid = "eb-acct-race-reconn";
          nextSessionValidUntil = aisFixture.consents.days180.validUntil;
          const reconCb = await app.inject({
            method: "GET",
            url: `/api/v1/banks/callback?code=race-reconn-cb&state=${encodeURIComponent(lastAuthStateSent!)}`,
            headers: readHeaders(owner, workspaceId),
          });
          expect(reconCb.statusCode).toBe(200);
        },
      },
    );

    expect(result.skippedReason).toBe("mapping_confirmation_required");

    const connAfter = await adminPool.query<{
      last_error_code: string | null;
      next_sync_at: Date | null;
    }>(
      `SELECT last_error_code, next_sync_at
       FROM public.bank_connections WHERE id = $1::uuid`,
      [connectionId],
    );
    expect(connAfter.rows[0]).toEqual({
      last_error_code: ACCOUNT_MAPPING_CONFIRMATION_REQUIRED_CODE,
      next_sync_at: null,
    });

    const schedAfter = await adminPool.query<{ enabled: boolean }>(
      `SELECT enabled FROM public.job_schedules
       WHERE kind = $1::text AND resource_id = $2::uuid`,
      [BANK_SYNC_CONNECTION_JOB_KIND, connectionId],
    );
    expect(schedAfter.rows.every((r) => !r.enabled)).toBe(true);
  });

  it("keeps the 6h recurring sync schedule enabled when saving account mappings during transient status = error", async () => {
    const localAccId = await createLocalAccount("mBank Transient Error Map");
    const { connectionId, linkId } = await connectAndMapBank({
      localAccountId: localAccId,
      accountUid: "eb-acct-err-map",
      validUntil: aisFixture.consents.days180.validUntil,
    });

    clockMs = Date.parse("2027-03-10T12:00:00.000Z");
    behavior = "transient_500";
    await expect(
      sync(
        ctxOwner,
        { id: connectionId, provider: ENABLE_BANKING_PROVIDER_ID },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: enableProvider,
          now: () => new Date(clockMs),
        },
      ),
    ).rejects.toBeInstanceOf(EnableBankingHttpError);

    const errConn = await adminPool.query<{ status: string }>(
      "SELECT status FROM public.bank_connections WHERE id = $1::uuid",
      [connectionId],
    );
    expect(errConn.rows[0]?.status).toBe("error");

    // Save mappings while in transient error status -> 6h schedule MUST remain enabled!
    const mapWhileErrorRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${connectionId}/accounts`,
      headers: writeHeaders(owner, workspaceId, "map-while-error"),
      payload: {
        mappings: [{ linkId, accountId: localAccId }],
      },
    });
    expect(mapWhileErrorRes.statusCode).toBe(200);
    expect(mapWhileErrorRes.json().connection.nextSyncAt).not.toBeNull();

    const schedRow = await adminPool.query<{ enabled: boolean }>(
      `SELECT enabled FROM public.job_schedules
       WHERE kind = $1::text AND resource_id = $2::uuid`,
      [BANK_SYNC_CONNECTION_JOB_KIND, connectionId],
    );
    expect(schedRow.rows.some((r) => r.enabled)).toBe(true);
  });

  it("clamps watermark_date <= todayDay and since <= todayDay - 3 days even when post-dated future bookings arrive", async () => {
    const localAccId = await createLocalAccount("mBank Future Dated");
    const { connectionId, linkId } = await connectAndMapBank({
      localAccountId: localAccId,
      accountUid: "eb-acct-future-1",
      validUntil: aisFixture.consents.days180.validUntil,
      initialWatermark: "2027-02-25",
    });

    // Today is 2027-03-02, bank returns a transaction booked on 2027-03-12 (+10 days in future!)
    clockMs = Date.parse("2027-03-02T12:00:00.000Z");
    txPullCalls = [];
    behavior = "single_page_future_dated";

    const booked = await sync(
      ctxOwner,
      { id: connectionId, provider: ENABLE_BANKING_PROVIDER_ID },
      {
        pool: appPool,
        keyring,
        bankSyncProvider: enableProvider,
        now: () => new Date(clockMs),
      },
    );
    expect(booked).toBe(2);

    const linkAfter = await adminPool.query<{ watermark_date: string | null }>(
      `SELECT watermark_date::text AS watermark_date
       FROM public.bank_account_links WHERE id = $1::uuid`,
      [linkId],
    );
    // Clamped strictly to todayDay ("2027-03-02"), NOT "2027-03-12"!
    expect(linkAfter.rows[0]?.watermark_date).toBe("2027-03-02");

    // Subsequent sync on the same day queries date_from = 2027-02-27 (todayDay - 3 days)!
    clockMs = Date.parse("2027-03-02T18:00:00.000Z");
    txPullCalls = [];
    await sync(
      ctxOwner,
      { id: connectionId, provider: ENABLE_BANKING_PROVIDER_ID },
      {
        pool: appPool,
        keyring,
        bankSyncProvider: enableProvider,
        now: () => new Date(clockMs),
      },
    );
    expect(txPullCalls[0]?.dateFrom).toBe("2027-02-27");
  });
});
