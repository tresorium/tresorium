import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import { exportAll } from "../../apps/api/src/export.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  type Anchor,
  beginOpeningAnchorPreview,
  canSubmitWithOpeningFlow,
  createInitialOpeningFlowState,
  createOpeningPreviewGuard,
  deriveOpening,
  failOpeningAnchorPreview,
  markOpeningAnchorDirty,
  type Opening,
  rebaseOpeningBackwards,
  resetOpeningAnchorFlow,
  setOpeningAnchorAccepted,
  succeedOpeningAnchorPreview,
} from "../../packages/core/src/opening.js";
import { ValidationError } from "../../packages/core/src/types.js";
import { reconstructDailyNetWorth } from "../../packages/core/src/wealth/netWorth.js";
import { registerPlCountryPack } from "../../packages/country-packs/pl/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { assertM3v2Namespaces, loadWebLocaleNamespaces } from "../locales.js";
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

async function collectAsyncIterable(
  iterable: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function makeMbankCsv(
  rows: ReadonlyArray<{
    readonly day: string;
    readonly desc: string;
    readonly amountPln: string;
  }>,
): string {
  const header = [
    "mBank S.A. Bankowość Detaliczna;",
    "#Klient;JAN KOWALSKI;",
    "#Za okres;2026-01-01;2026-12-31;",
    "#Waluta;PLN;",
    "",
    "#Data operacji;#Opis operacji;#Rachunek;#Kategoria;#Kwota;",
  ];
  const lines = rows.map(
    (r) => `${r.day};${r.desc};eKonto 1140...;Inne;${r.amountPln} PLN;`,
  );
  return [...header, ...lines].join("\n");
}

function toBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

describe("M3v2-05 · Pure deriveOpening & rebaseOpeningBackwards domain math", () => {
  it("computes after anchor as 800000n - 350000n = 450000n including 100000n pre-existing and deduplicates identical IDs", () => {
    const existing = { id: "tx-db-1", day: "2026-03-01", minor: 100000n };
    const imported1 = { id: "tx-imp-1", day: "2026-03-05", minor: 150000n };
    const imported2 = { id: "tx-imp-2", day: "2026-03-10", minor: 100000n };
    const anchor: Anchor = {
      kind: "after",
      day: "2026-03-10",
      minor: 800000n,
    };

    const opening: Opening = deriveOpening(anchor, "2026-03-01", [
      existing,
      imported1,
      imported2,
    ]);
    expect(opening).toEqual({
      on: "2026-03-01",
      minor: 450000n,
      delta: 350000n,
    });

    // Repeating with duplicated movement IDs produces zero change
    const repeated = deriveOpening(anchor, "2026-03-01", [
      existing,
      imported1,
      imported2,
      imported1,
      imported2,
    ]);
    expect(repeated).toEqual(opening);
  });

  it("rebases opening backwards from 450000n to 400000n when an older +50000n inflow arrives and stays idempotent on repeat", () => {
    const posted = [
      { id: "tx-old-1", day: "2026-02-15", minor: 50000n },
      { id: "tx-db-1", day: "2026-03-01", minor: 100000n },
      { id: "tx-imp-1", day: "2026-03-05", minor: 150000n },
      { id: "tx-imp-2", day: "2026-03-10", minor: 100000n },
    ];

    const rebased = rebaseOpeningBackwards(
      { on: "2026-03-01", minor: 450000n, state: "known" },
      posted,
    );
    expect(rebased).toEqual({
      on: "2026-02-15",
      minor: 400000n,
      delta: 50000n,
    });

    // Re-running on the already-rebased opening produces zero change
    const rebasedAgain = rebaseOpeningBackwards(
      { on: rebased.on, minor: rebased.minor, state: "known" },
      posted,
    );
    expect(rebasedAgain).toEqual({
      on: "2026-02-15",
      minor: 400000n,
      delta: 0n,
    });
  });

  it("enforces before anchor strictly right before the first entry and rejects dates after the first entry", () => {
    const posted = [
      { id: "tx-1", day: "2026-03-01", minor: 100000n },
      { id: "tx-2", day: "2026-03-05", minor: 250000n },
    ];

    // On first entry day -> balance immediately before first entry (entries on 2026-03-01 NOT subtracted)
    expect(
      deriveOpening(
        { kind: "before", day: "2026-03-01", minor: 450000n },
        "2026-03-01",
        posted,
      ),
    ).toEqual({
      on: "2026-03-01",
      minor: 450000n,
      delta: 0n,
    });

    // Strictly before first entry day -> preserved as opening_balance_on <= first
    expect(
      deriveOpening(
        { kind: "before", day: "2026-02-28", minor: 450000n },
        "2026-03-01",
        posted,
      ),
    ).toEqual({
      on: "2026-02-28",
      minor: 450000n,
      delta: 0n,
    });

    // Date after the first entry -> rejected
    expect(() =>
      deriveOpening(
        { kind: "before", day: "2026-03-05", minor: 450000n },
        "2026-03-01",
        posted,
      ),
    ).toThrow(ValidationError);
  });

  it("evaluates on anchor as end-of-day inclusive balance (subtracting entries <= anchor.day only)", () => {
    const posted = [
      { id: "tx-1", day: "2026-03-01", minor: 100000n },
      { id: "tx-2", day: "2026-03-05", minor: 150000n },
      { id: "tx-3", day: "2026-03-10", minor: 100000n },
    ];

    const opening = deriveOpening(
      { kind: "on", day: "2026-03-05", minor: 700000n },
      "2026-03-01",
      posted,
    );
    expect(opening).toEqual({
      on: "2026-03-01",
      minor: 450000n,
      delta: 250000n,
    });
  });

  it("returns minor=null for unknown anchor and marks net-worth reconstruction incomplete with opening_balance gap", () => {
    const opening = deriveOpening({ kind: "unknown" }, "2026-03-01", [
      { id: "tx-1", day: "2026-03-01", minor: 100000n },
    ]);
    expect(opening).toEqual({
      on: "2026-03-01",
      minor: null,
      delta: 0n,
    });

    const accId = crypto.randomUUID();
    const series = reconstructDailyNetWorth({
      from: "2026-03-01",
      to: "2026-03-03",
      baseCurrency: "PLN",
      accounts: [
        {
          id: accId,
          currency: "PLN",
          openingBalanceMinor: 0n,
          openingBalanceOn: "2026-03-01",
          openingState: "unknown",
        },
      ],
      transactions: [
        {
          id: crypto.randomUUID(),
          accountId: accId,
          bookedOn: "2026-03-02",
          amountMinor: 50000n,
          status: "posted",
        },
      ],
    });

    for (const pt of series) {
      expect(pt.cash).toBe(0n);
      expect(pt.isComplete).toBe(false);
      expect(pt.missing).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "opening_balance",
            instrument: `account:${accId}`,
            currency: "PLN",
            reason: "UNKNOWN_OPENING_BALANCE",
          }),
        ]),
      );
    }
  });

  it("blocks submit on unapplied anchor edits, failed previews, stale acceptance, out-of-order responses, and resets cleanly on cancel/account/file change", () => {
    type UiAnchor =
      | { readonly kind: "before" | "after" | "on"; readonly day: string; readonly minor: string }
      | { readonly kind: "unknown" };

    // 1. Initial clean state ("keep") allows submit when acceptance is not required
    let state = createInitialOpeningFlowState<UiAnchor>();
    expect(state.appliedAnchor).toBeUndefined();
    expect(
      canSubmitWithOpeningFlow({ state, busy: false, requiresAcceptance: false }),
    ).toBe(true);

    // 2. Selecting "unknown" -> begin does NOT mutate appliedAnchor until preview succeeds
    state = beginOpeningAnchorPreview(state);
    expect(state.appliedAnchor).toBeUndefined();
    expect(state.dirty).toBe(true);
    expect(
      canSubmitWithOpeningFlow({ state, busy: true, requiresAcceptance: true }),
    ).toBe(false);

    state = succeedOpeningAnchorPreview(state, { kind: "unknown" });
    expect(state.appliedAnchor).toEqual({ kind: "unknown" });
    expect(state.dirty).toBe(false);
    expect(state.failed).toBe(false);
    expect(state.accepted).toBe(false);
    expect(
      canSubmitWithOpeningFlow({ state, busy: false, requiresAcceptance: true }),
    ).toBe(false);

    state = setOpeningAnchorAccepted(state, true);
    expect(state.accepted).toBe(true);
    expect(
      canSubmitWithOpeningFlow({ state, busy: false, requiresAcceptance: true }),
    ).toBe(true);

    // 3. Switching to "before" or editing amount/date marks dirty, clears acceptance, and blocks submit
    //    (prevents silently submitting the previous { kind: "unknown" } anchor!)
    state = markOpeningAnchorDirty(state);
    expect(state.dirty).toBe(true);
    expect(state.accepted).toBe(false);
    expect(
      canSubmitWithOpeningFlow({ state, busy: false, requiresAcceptance: false }),
    ).toBe(false);
    expect(
      canSubmitWithOpeningFlow({ state, busy: false, requiresAcceptance: true }),
    ).toBe(false);
    // Cannot accept while dirty
    expect(setOpeningAnchorAccepted(state, true).accepted).toBe(false);

    // 4. Failed preview (e.g. 422 ANCHOR_BEFORE_AFTER_FIRST) keeps prior appliedAnchor untouched
    //    (never writes rejected anchor) and keeps submit strictly disabled
    state = beginOpeningAnchorPreview(state);
    state = failOpeningAnchorPreview(state, "ANCHOR_BEFORE_AFTER_FIRST");
    expect(state.appliedAnchor).toEqual({ kind: "unknown" });
    expect(state.dirty).toBe(true);
    expect(state.failed).toBe(true);
    expect(state.error).toBe("ANCHOR_BEFORE_AFTER_FIRST");
    expect(state.accepted).toBe(false);
    expect(
      canSubmitWithOpeningFlow({ state, busy: false, requiresAcceptance: false }),
    ).toBe(false);
    expect(setOpeningAnchorAccepted(state, true).accepted).toBe(false);

    // 5. Successful recalculate commits new anchor cleanly
    const validBefore: UiAnchor = {
      kind: "before",
      day: "2026-03-01",
      minor: "500000",
    };
    state = beginOpeningAnchorPreview(state);
    state = succeedOpeningAnchorPreview(state, validBefore);
    expect(state.appliedAnchor).toEqual(validBefore);
    expect(state.dirty).toBe(false);
    expect(state.failed).toBe(false);
    expect(state.error).toBeNull();
    expect(state.accepted).toBe(false);
    expect(
      canSubmitWithOpeningFlow({ state, busy: false, requiresAcceptance: false }),
    ).toBe(true);

    // 6. Cancel / file change / account switch resets appliedAnchor, dirty, failed, error, accepted
    state = setOpeningAnchorAccepted(state, true);
    state = resetOpeningAnchorFlow<UiAnchor>();
    expect(state).toEqual({
      appliedAnchor: undefined,
      dirty: false,
      failed: false,
      error: null,
      accepted: false,
    });

    // 7. Out-of-order preview race guard aborts superseded requests & dialog close cancels in-flight
    const guard = createOpeningPreviewGuard();
    const first = guard.nextToken();
    expect(guard.isCurrent(first.seq, first.signal)).toBe(true);
    expect(first.signal.aborted).toBe(false);

    const second = guard.nextToken();
    expect(first.signal.aborted).toBe(true);
    expect(guard.isCurrent(first.seq, first.signal)).toBe(false);
    expect(second.signal.aborted).toBe(false);
    expect(guard.isCurrent(second.seq, second.signal)).toBe(true);

    guard.cancel();
    expect(second.signal.aborted).toBe(true);
    expect(guard.isCurrent(second.seq, second.signal)).toBe(false);
  });
});

describe("M3v2-05 · End-to-end opening balance paths, rebase idempotency, 409 revision guard & unknown-state propagation", () => {
  const baseUrl = "http://localhost:3000";
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;

  interface AuthedUser {
    readonly userId: string;
    readonly workspaceId: string;
    readonly jar: Map<string, string>;
    csrfToken: string;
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

    const sessionRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(sessionRes.statusCode).toBe(200);
    const workspaceId = (sessionRes.json() as { workspaceId: string })
      .workspaceId;

    return { userId, workspaceId, jar, csrfToken };
  }

  function writeHeaders(
    user: AuthedUser,
    idempotencyKey?: string,
  ): Record<string, string> {
    return {
      origin: baseUrl,
      cookie: toCookieHeader(user.jar),
      "x-csrf-token": user.csrfToken,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    };
  }

  async function createAccount(
    user: AuthedUser,
    input: {
      readonly name: string;
      readonly currency?: string;
      readonly openingBalanceMinor?: string | null;
      readonly openingBalanceOn: string;
      readonly openingState?: "known" | "unknown";
      readonly visibility?: "shared" | "private";
    },
  ): Promise<{
    readonly id: string;
    readonly revision: string;
    readonly openingState: "known" | "unknown";
    readonly openingBalanceMinor: string | null;
    readonly openingBalanceOn: string;
    readonly balanceMinor: string | null;
  }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(user, `acc-${crypto.randomUUID()}`),
      payload: {
        name: input.name,
        kind: "checking",
        currency: input.currency ?? "PLN",
        visibility: input.visibility ?? "shared",
        openingBalanceOn: input.openingBalanceOn,
        ...(input.openingBalanceMinor !== undefined
          ? { openingBalanceMinor: input.openingBalanceMinor }
          : {}),
        ...(input.openingState !== undefined
          ? { openingState: input.openingState }
          : {}),
      },
    });
    expect(res.statusCode).toBe(201);
    return (
      res.json() as {
        account: {
          id: string;
          revision: string;
          openingState: "known" | "unknown";
          openingBalanceMinor: string | null;
          openingBalanceOn: string;
          balanceMinor: string | null;
        };
      }
    ).account;
  }

  beforeAll(async () => {
    registerPlCountryPack();
    db = await createTestDatabase();
    const expectedVersions = await getExpectedMigrationVersions();
    const migrated = await migrate({ connectionString: db.connectionString });
    expect(migrated.appliedVersions).toEqual(expectedVersions);
    expect(migrated.appliedVersions).toContain(31);

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

    adminPool = db.createPool();
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    const keyring = createKeyring({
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
        rpName: "Tresorium Test",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
      },
    });
  }, 120_000);

  afterAll(async () => {
    if (app) await app.close();
    await db?.cleanup();
  }, 60_000);

  it("derives 800000 - 350000 = 450000 (with 100000 already in DB), stays idempotent on repeat, and rebases older +50000 inflow to 400000 once", async () => {
    const owner = await signUpUser("RebaseOwner");
    const acc = await createAccount(owner, {
      name: "mBank Main",
      openingBalanceMinor: "0",
      openingBalanceOn: "2026-03-01",
    });

    // Seed 100000n posted transaction already in DB + a voided transaction (-99999n) that MUST be ignored
    const postRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(owner, `tx-pre-${crypto.randomUUID()}`),
      payload: {
        accountId: acc.id,
        bookedOn: "2026-03-01",
        amountMinor: "100000",
        payee: "Pracodawca",
        title: "Premia w bazie",
      },
    });
    expect(postRes.statusCode).toBe(201);

    const voidCandidate = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(owner, `tx-void-${crypto.randomUUID()}`),
      payload: {
        accountId: acc.id,
        bookedOn: "2026-03-02",
        amountMinor: "-99999",
        payee: "Anulowana",
        title: "Voided tx must be excluded",
      },
    });
    expect(voidCandidate.statusCode).toBe(201);
    const voidTx = (
      voidCandidate.json() as { transaction: { id: string; revision: string } }
    ).transaction;
    const voidRes = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${voidTx.id}/void`,
      headers: writeHeaders(owner, `void-${crypto.randomUUID()}`),
      payload: {
        revision: voidTx.revision,
      },
    });
    expect(voidRes.statusCode).toBe(200);

    // 1) Preview CSV with +150000n and +100000n (250000n new + 100000n existing = 350000n) and closing balance 800000n
    const marchCsv = makeMbankCsv([
      { day: "2026-03-05", desc: "Przelew A", amountPln: "1500,00" },
      { day: "2026-03-10", desc: "Przelew B", amountPln: "1000,00" },
    ]);
    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(owner),
      payload: {
        accountId: acc.id,
        fileBase64: toBase64(marchCsv),
        openingAnchor: {
          kind: "after",
          day: "2026-03-10",
          minor: "800000",
        },
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json() as {
      status: string;
      batch: { id: string; revision: string; inputHash: string };
      opening: {
        accountRevision: string;
        currency: string;
        mode: string;
        proposed: { state: string; on: string; minor: string | null };
        equation: {
          currency: string;
          anchorMinor: string | null;
          existingPostedMinor: string;
          newImportMinor: string;
          deltaMinor: string;
          openingMinor: string | null;
        };
        changed: boolean;
        requiresAcceptance: boolean;
      };
    };
    expect(preview.status).toBe("ready");
    expect(preview.opening.mode).toBe("after");
    expect(preview.opening.currency).toBe("PLN");
    expect(preview.opening.equation.anchorMinor).toBe("800000");
    expect(preview.opening.equation.existingPostedMinor).toBe("100000");
    expect(preview.opening.equation.newImportMinor).toBe("250000");
    expect(preview.opening.equation.deltaMinor).toBe("350000");
    expect(preview.opening.equation.openingMinor).toBe("450000");
    expect(preview.opening.proposed).toEqual({
      state: "known",
      on: "2026-03-01",
      minor: "450000",
    });
    expect(preview.opening.changed).toBe(true);
    expect(preview.opening.requiresAcceptance).toBe(true);

    // 2) Commit without explicit acceptance MUST fail with 422 and leave DB untouched
    const unacceptedCommit = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${preview.batch.id}/commit`,
      headers: writeHeaders(owner, `commit-no-acc-${crypto.randomUUID()}`),
      payload: {
        revision: preview.batch.revision,
        inputHash: preview.batch.inputHash,
        openingAnchor: {
          kind: "after",
          day: "2026-03-10",
          minor: "800000",
        },
        expectedAccountRevision: preview.opening.accountRevision,
      },
    });
    expect(unacceptedCommit.statusCode).toBe(422);
    expect(unacceptedCommit.json().code).toBe(
      "OPENING_CHANGE_ACCEPTANCE_REQUIRED",
    );

    // 3) Commit with explicit acceptance succeeds and sets opening_balance_minor = 450000
    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${preview.batch.id}/commit`,
      headers: writeHeaders(owner, `commit-after-${crypto.randomUUID()}`),
      payload: {
        revision: preview.batch.revision,
        inputHash: preview.batch.inputHash,
        openingAnchor: {
          kind: "after",
          day: "2026-03-10",
          minor: "800000",
        },
        expectedAccountRevision: preview.opening.accountRevision,
        acceptOpeningChange: true,
      },
    });
    expect(commitRes.statusCode).toBe(200);
    const committed = commitRes.json() as {
      postedCount: number;
      opening: {
        accountRevision: string;
        state: string;
        on: string;
        minor: string | null;
        delta: string;
        changed: boolean;
      };
    };
    expect(committed.postedCount).toBe(2);
    expect(committed.opening.state).toBe("known");
    expect(committed.opening.on).toBe("2026-03-01");
    expect(committed.opening.minor).toBe("450000");
    expect(committed.opening.delta).toBe("350000");
    expect(committed.opening.changed).toBe(true);

    const balAfter1 = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${acc.id}/balance?day=2026-03-10`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(balAfter1.statusCode).toBe(200);
    expect(balAfter1.json().minor).toBe("800000");

    // 4) Re-running the exact same import produces ZERO change
    const repeatPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(owner),
      payload: {
        accountId: acc.id,
        fileBase64: toBase64(marchCsv),
        openingAnchor: {
          kind: "after",
          day: "2026-03-10",
          minor: "800000",
        },
      },
    });
    expect(repeatPreviewRes.statusCode).toBe(200);
    const repeatPreview = repeatPreviewRes.json() as typeof preview;
    expect(repeatPreview.opening.equation.existingPostedMinor).toBe("350000");
    expect(repeatPreview.opening.equation.newImportMinor).toBe("0");
    expect(repeatPreview.opening.equation.openingMinor).toBe("450000");
    expect(repeatPreview.opening.changed).toBe(false);
    expect(repeatPreview.opening.requiresAcceptance).toBe(false);

    const repeatCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${repeatPreview.batch.id}/commit`,
      headers: writeHeaders(owner, `commit-repeat-${crypto.randomUUID()}`),
      payload: {
        revision: repeatPreview.batch.revision,
        inputHash: repeatPreview.batch.inputHash,
        openingAnchor: {
          kind: "after",
          day: "2026-03-10",
          minor: "800000",
        },
        expectedAccountRevision: repeatPreview.opening.accountRevision,
      },
    });
    expect(repeatCommitRes.statusCode).toBe(200);
    const repeatCommitted = repeatCommitRes.json() as typeof committed;
    expect(repeatCommitted.postedCount).toBe(0);
    expect(repeatCommitted.opening.changed).toBe(false);
    expect(repeatCommitted.opening.minor).toBe("450000");
    expect(repeatCommitted.opening.accountRevision).toBe(
      committed.opening.accountRevision,
    );

    // 5) Older inflow +50000n (2026-02-15) rebases opening backwards to 400000n on 2026-02-15
    const febCsv = makeMbankCsv([
      { day: "2026-02-15", desc: "Wcześniejszy wpływ", amountPln: "500,00" },
    ]);
    const olderPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(owner),
      payload: {
        accountId: acc.id,
        fileBase64: toBase64(febCsv),
      },
    });
    expect(olderPreviewRes.statusCode).toBe(200);
    const olderPreview = olderPreviewRes.json() as typeof preview;
    expect(olderPreview.opening.mode).toBe("rebase_backward");
    expect(olderPreview.opening.equation.anchorMinor).toBe("450000");
    expect(olderPreview.opening.equation.newImportMinor).toBe("50000");
    expect(olderPreview.opening.equation.deltaMinor).toBe("50000");
    expect(olderPreview.opening.equation.openingMinor).toBe("400000");
    expect(olderPreview.opening.proposed).toEqual({
      state: "known",
      on: "2026-02-15",
      minor: "400000",
    });
    expect(olderPreview.opening.changed).toBe(true);
    expect(olderPreview.opening.requiresAcceptance).toBe(true);

    // Without acceptance -> 422
    const olderUnaccepted = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${olderPreview.batch.id}/commit`,
      headers: writeHeaders(owner, `commit-old-no-${crypto.randomUUID()}`),
      payload: {
        revision: olderPreview.batch.revision,
        inputHash: olderPreview.batch.inputHash,
        expectedAccountRevision: olderPreview.opening.accountRevision,
      },
    });
    expect(olderUnaccepted.statusCode).toBe(422);

    // With acceptance -> commits and rebases to 400000n on 2026-02-15
    const olderCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${olderPreview.batch.id}/commit`,
      headers: writeHeaders(owner, `commit-old-ok-${crypto.randomUUID()}`),
      payload: {
        revision: olderPreview.batch.revision,
        inputHash: olderPreview.batch.inputHash,
        expectedAccountRevision: olderPreview.opening.accountRevision,
        acceptOpeningChange: true,
      },
    });
    expect(olderCommitRes.statusCode).toBe(200);
    const olderCommitted = olderCommitRes.json() as typeof committed;
    expect(olderCommitted.postedCount).toBe(1);
    expect(olderCommitted.opening.on).toBe("2026-02-15");
    expect(olderCommitted.opening.minor).toBe("400000");
    expect(olderCommitted.opening.delta).toBe("50000");
    expect(olderCommitted.opening.changed).toBe(true);

    // Balances preserved across entire timeline
    const balFeb15 = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${acc.id}/balance?day=2026-02-15`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(balFeb15.json().minor).toBe("450000");

    const balMar10 = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${acc.id}/balance?day=2026-03-10`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(balMar10.json().minor).toBe("800000");

    // Repeating older CSV produces ZERO change
    const olderRepeatPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(owner),
      payload: {
        accountId: acc.id,
        fileBase64: toBase64(febCsv),
      },
    });
    expect(olderRepeatPreviewRes.statusCode).toBe(200);
    const olderRepeatPreview = olderRepeatPreviewRes.json() as typeof preview;
    expect(olderRepeatPreview.opening.changed).toBe(false);
    expect(olderRepeatPreview.opening.requiresAcceptance).toBe(false);
    expect(olderRepeatPreview.opening.proposed.minor).toBe("400000");

    const olderRepeatCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${olderRepeatPreview.batch.id}/commit`,
      headers: writeHeaders(owner, `commit-old-rep-${crypto.randomUUID()}`),
      payload: {
        revision: olderRepeatPreview.batch.revision,
        inputHash: olderRepeatPreview.batch.inputHash,
        expectedAccountRevision: olderRepeatPreview.opening.accountRevision,
      },
    });
    expect(olderRepeatCommitRes.statusCode).toBe(200);
    const olderRepeatCommitted = olderRepeatCommitRes.json() as typeof committed;
    expect(olderRepeatCommitted.postedCount).toBe(0);
    expect(olderRepeatCommitted.opening.changed).toBe(false);
    expect(olderRepeatCommitted.opening.accountRevision).toBe(
      olderCommitted.opening.accountRevision,
    );
  });

  it("returns 409 when account revision changes after preview before commit", async () => {
    const owner = await signUpUser("RevisionGuardOwner");
    const acc = await createAccount(owner, {
      name: "Revision Account",
      openingBalanceMinor: "100000",
      openingBalanceOn: "2026-03-01",
    });

    const csv = makeMbankCsv([
      { day: "2026-03-05", desc: "Wpływ", amountPln: "200,00" },
    ]);
    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(owner),
      payload: {
        accountId: acc.id,
        fileBase64: toBase64(csv),
        openingAnchor: {
          kind: "after",
          day: "2026-03-05",
          minor: "300000",
        },
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json() as {
      batch: { id: string; revision: string; inputHash: string };
      opening: { accountRevision: string };
    };

    // Mutate account AFTER preview -> bumps revision
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${acc.id}`,
      headers: writeHeaders(owner, `patch-rev-${crypto.randomUUID()}`),
      payload: {
        revision: acc.revision,
        name: "Revision Account Renamed",
      },
    });
    expect(patchRes.statusCode).toBe(200);

    // Committing with stale account revision MUST return 409 and post nothing
    const staleCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${preview.batch.id}/commit`,
      headers: writeHeaders(owner, `commit-stale-${crypto.randomUUID()}`),
      payload: {
        revision: preview.batch.revision,
        inputHash: preview.batch.inputHash,
        openingAnchor: {
          kind: "after",
          day: "2026-03-05",
          minor: "300000",
        },
        expectedAccountRevision: preview.opening.accountRevision,
        acceptOpeningChange: true,
      },
    });
    expect(staleCommitRes.statusCode).toBe(409);

    const txRes = await app.inject({
      method: "GET",
      url: `/api/v1/transactions?accountId=${acc.id}`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(txRes.statusCode).toBe(200);
    expect((txRes.json() as { transactions: unknown[] }).transactions).toHaveLength(0);
  });

  it("handles unknown opening balance: technical zero in SQL, balance=null in DTOs, expenses preserved, gaps marked in net worth and forecast, and versioned account correction works", async () => {
    const owner = await signUpUser("UnknownOpeningOwner");

    // Enable investments_net_worth & goals so we can verify net worth + goals behavior
    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(owner, `mods-${crypto.randomUUID()}`),
      payload: {
        enabledModules: ["investments_net_worth", "goals", "subscriptions_cards"],
      },
    });
    expect(modRes.statusCode).toBe(200);

    // Create account with openingState: 'unknown'
    const acc = await createAccount(owner, {
      name: "Unknown Start ROR",
      openingBalanceOn: "2026-03-01",
      openingState: "unknown",
    });
    expect(acc.openingState).toBe("unknown");
    expect(acc.openingBalanceMinor).toBeNull();
    expect(acc.balanceMinor).toBeNull();

    // Verify SQL stores technical 0 while opening_state = 'unknown'
    const sqlRow = await adminPool.query<{
      opening_state: string;
      opening_balance_minor: string;
    }>(
      `SELECT opening_state, opening_balance_minor::text AS opening_balance_minor
       FROM public.accounts WHERE id = $1::uuid`,
      [acc.id],
    );
    expect(sqlRow.rows[0]).toEqual({
      opening_state: "unknown",
      opening_balance_minor: "0",
    });

    // Post real spending (-12000n) and income (+50000n) on the unknown-opening account
    const expRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(owner, `tx-exp-${crypto.randomUUID()}`),
      payload: {
        accountId: acc.id,
        bookedOn: "2026-03-05",
        amountMinor: "-12000",
        payee: "Biedronka",
        title: "Zakupy spożywcze",
      },
    });
    expect(expRes.statusCode).toBe(201);

    const incRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(owner, `tx-inc-${crypto.randomUUID()}`),
      payload: {
        accountId: acc.id,
        bookedOn: "2026-03-10",
        amountMinor: "50000",
        payee: "Klient",
        title: "Wpływ",
      },
    });
    expect(incRes.statusCode).toBe(201);

    // 1. Account list & balance endpoints strictly return null (NEVER technical 0 or 38000!)
    const listRes = await app.inject({
      method: "GET",
      url: "/api/v1/accounts?day=2026-03-15",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(listRes.statusCode).toBe(200);
    const listedAcc = (
      listRes.json() as {
        accounts: Array<{
          id: string;
          openingState: string;
          openingBalanceMinor: string | null;
          balanceMinor: string | null;
        }>;
      }
    ).accounts.find((a) => a.id === acc.id)!;
    expect(listedAcc.openingState).toBe("unknown");
    expect(listedAcc.openingBalanceMinor).toBeNull();
    expect(listedAcc.balanceMinor).toBeNull();

    const balRes = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${acc.id}/balance?day=2026-03-15`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(balRes.statusCode).toBe(200);
    const balance = (balRes.json() as { minor: string | null }).minor;
    expect(balance).toBeNull();

    // 2. Cashflow report preserves spending/income and NEVER leaks technical zero into accountBalances/balancesByCurrency
    const reportRes = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?from=2026-03-01&to=2026-04-01&balanceAsOf=2026-03-15",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(reportRes.statusCode).toBe(200);
    const rep = (
      reportRes.json() as {
        report: {
          income: string;
          expense: string;
          accountBalances: Array<{ accountId: string }>;
          balancesByCurrency: Array<{ currency: string; totalMinor: string }>;
          unknownBalanceAccountIds?: string[];
        };
      }
    ).report;
    expect(rep.expense).toBe("12000");
    expect(rep.income).toBe("50000");
    expect(rep.accountBalances.find((a) => a.accountId === acc.id)).toBeUndefined();
    expect(rep.balancesByCurrency).toHaveLength(0);
    expect(rep.unknownBalanceAccountIds).toContain(acc.id);

    // 3. Forecast marks the opening-balance gap and does NOT include fake 38000 balance
    const forecastRes = await app.inject({
      method: "GET",
      url: "/api/v1/forecast?months=3&asOf=2026-03-15",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(forecastRes.statusCode).toBe(200);
    const fc = forecastRes.json() as {
      openingBalanceMinor: string;
      isComplete: boolean;
      missing: string[];
      unknownOpeningAccountIds: string[];
    };
    expect(fc.openingBalanceMinor).toBe("0");
    expect(fc.isComplete).toBe(false);
    expect(fc.missing).toContain("UNKNOWN_OPENING_BALANCE");
    expect(fc.unknownOpeningAccountIds).toContain(acc.id);

    // 4. Net worth backfill marks isComplete = false with opening_balance gap and cashMinor = "0"
    const bfRes = await app.inject({
      method: "POST",
      url: "/api/v1/net-worth/backfill",
      headers: writeHeaders(owner, `bf-unk-${crypto.randomUUID()}`),
      payload: {
        view: "all",
        from: "2026-03-01",
        to: "2026-03-15",
        publish: true,
      },
    });
    expect(bfRes.statusCode).toBe(200);

    const nwRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history?view=all&from=2026-03-01&to=2026-03-15",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(nwRes.statusCode).toBe(200);
    const nw = nwRes.json() as {
      days: Array<{
        day: string;
        cashMinor: string;
        isComplete: boolean;
        missing: Array<{ kind: string; instrument: string; reason: string }>;
      }>;
    };
    expect(nw.days.length).toBeGreaterThan(0);
    const mar15 = nw.days.find((d) => d.day === "2026-03-15")!;
    expect(mar15.cashMinor).toBe("0");
    expect(mar15.isComplete).toBe(false);
    expect(mar15.missing).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "opening_balance",
          instrument: `account:${acc.id}`,
          reason: "UNKNOWN_OPENING_BALANCE",
        }),
      ]),
    );

    // 5. Goals do not expose technical balance or allow dedicating an unknown-opening account
    const goalsListRes = await app.inject({
      method: "GET",
      url: "/api/v1/goals?asOf=2026-03-15",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(goalsListRes.statusCode).toBe(200);
    expect(
      (goalsListRes.json() as { accounts: Array<{ accountId: string }> })
        .accounts.find((a) => a.accountId === acc.id),
    ).toBeUndefined();

    const dedGoalRes = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: writeHeaders(owner, `goal-unk-${crypto.randomUUID()}`),
      payload: {
        name: "Blocked Dedicated Goal",
        targetMinor: "100000",
        currency: "PLN",
        fundingMode: "dedicated_account",
        dedicatedAccountId: acc.id,
      },
    });
    expect(dedGoalRes.statusCode).toBe(409);

    // 6. Export + restore into fresh empty workspace preserves opening_state = 'unknown'
    const exportBytes = await collectAsyncIterable(
      exportAll(
        {
          workspace_id: owner.workspaceId,
          user_id: owner.userId,
          role: "owner",
        },
        { pool: appPool, view: "all" },
      ),
    );
    const restoreOwner = await signUpUser("RestoreUnknownOwner");
    const restoreCtx = {
      workspace_id: restoreOwner.workspaceId,
      user_id: restoreOwner.userId,
      role: "owner" as const,
    };
    const plan = await planRestore(restoreCtx, exportBytes, {
      pool: appPool,
      includePrivate: true,
      includeShared: true,
    });
    expect(plan.counts.accounts).toBe(1);
    await withScope(
      restoreCtx,
      (tx) =>
        restoreArchive(tx, restoreCtx, exportBytes, plan.digest, {
          includePrivate: true,
          includeShared: true,
        }),
      { pool: appPool },
    );
    const restoredAccounts = await withScope(
      restoreCtx,
      async (tx) => {
        const res = await tx.client.query<{
          opening_state: string;
          opening_balance_minor: string;
        }>("SELECT opening_state, opening_balance_minor::text FROM public.accounts");
        return res.rows;
      },
      { pool: appPool },
    );
    expect(restoredAccounts).toEqual([
      { opening_state: "unknown", opening_balance_minor: "0" },
    ]);

    // 7. Versioned account correction via PATCH /api/v1/accounts/:id (using 'on' anchor) resolves unknown -> known
    const openingPreviewRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${acc.id}/opening-preview`,
      headers: writeHeaders(owner),
      payload: {
        anchor: {
          kind: "on",
          day: "2026-03-05",
          minor: "88000",
        },
      },
    });
    expect(openingPreviewRes.statusCode).toBe(200);
    const openingPreview = openingPreviewRes.json() as {
      opening: {
        proposed: { state: string; on: string; minor: string | null };
        equation: { deltaMinor: string; openingMinor: string | null };
      };
    };
    // On 2026-03-05 only -12000n happened (not +50000n on 2026-03-10), so 88000 - (-12000) = 100000
    expect(openingPreview.opening.equation.deltaMinor).toBe("-12000");
    expect(openingPreview.opening.equation.openingMinor).toBe("100000");
    expect(openingPreview.opening.proposed).toEqual({
      state: "known",
      on: "2026-03-05",
      minor: "100000",
    });

    const patchResolveRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${acc.id}`,
      headers: writeHeaders(owner, `patch-resolve-${crypto.randomUUID()}`),
      payload: {
        revision: acc.revision,
        openingAnchor: {
          kind: "on",
          day: "2026-03-05",
          minor: "88000",
        },
      },
    });
    expect(patchResolveRes.statusCode).toBe(200);
    const resolvedAcc = (
      patchResolveRes.json() as {
        account: {
          openingState: string;
          openingBalanceMinor: string | null;
          openingBalanceOn: string;
          revision: string;
        };
      }
    ).account;
    expect(resolvedAcc.openingState).toBe("known");
    expect(resolvedAcc.openingBalanceMinor).toBe("100000");
    expect(resolvedAcc.openingBalanceOn).toBe("2026-03-05");

    // Balance on 2026-03-05 = 88000; on 2026-03-10 = 88000 + 50000 = 138000
    const balOn5 = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${acc.id}/balance?day=2026-03-05`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(balOn5.json().minor).toBe("88000");
    const balOn10 = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${acc.id}/balance?day=2026-03-10`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(balOn10.json().minor).toBe("138000");

    // Stale revision on PATCH -> 409
    const stalePatchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${acc.id}`,
      headers: writeHeaders(owner, `patch-stale-${crypto.randomUUID()}`),
      payload: {
        revision: acc.revision,
        openingAnchor: { kind: "unknown" },
      },
    });
    expect(stalePatchRes.statusCode).toBe(409);

    // PATCH openingBalanceOn after an existing posted transaction -> 422
    const invalidDatePatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${acc.id}`,
      headers: writeHeaders(owner, `patch-bad-date-${crypto.randomUUID()}`),
      payload: {
        revision: resolvedAcc.revision,
        openingBalanceOn: "2026-03-08",
      },
    });
    expect(invalidDatePatch.statusCode).toBe(422);
  });

  it("enforces anchor before and on paths via import preview/commit and verifies EN/PL day0.opening locale parity", async () => {
    const owner = await signUpUser("BeforePathOwner");
    const acc = await createAccount(owner, {
      name: "Before Path Checking",
      openingBalanceMinor: "0",
      openingBalanceOn: "2026-03-01",
    });

    const csv = makeMbankCsv([
      { day: "2026-03-01", desc: "Wpływ 1", amountPln: "1000,00" },
      { day: "2026-03-05", desc: "Wydatek 2", amountPln: "-200,00" },
    ]);

    // Anchor 'before' after first entry date -> 422
    const badBefore = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(owner),
      payload: {
        accountId: acc.id,
        fileBase64: toBase64(csv),
        openingAnchor: {
          kind: "before",
          day: "2026-03-05",
          minor: "500000",
        },
      },
    });
    expect(badBefore.statusCode).toBe(422);
    expect(badBefore.json().code).toBe("ANCHOR_BEFORE_AFTER_FIRST");

    // Anchor 'before' right before first entry (2026-03-01) -> 500000 untouched, balance on 2026-03-05 = 580000
    const goodBeforePreview = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(owner),
      payload: {
        accountId: acc.id,
        fileBase64: toBase64(csv),
        openingAnchor: {
          kind: "before",
          day: "2026-03-01",
          minor: "500000",
        },
      },
    });
    expect(goodBeforePreview.statusCode).toBe(200);
    const bp = goodBeforePreview.json() as {
      batch: { id: string; revision: string; inputHash: string };
      opening: {
        accountRevision: string;
        proposed: { on: string; minor: string | null };
        equation: { deltaMinor: string; openingMinor: string | null };
      };
    };
    expect(bp.opening.equation.deltaMinor).toBe("0");
    expect(bp.opening.equation.openingMinor).toBe("500000");
    expect(bp.opening.proposed).toEqual({
      state: "known",
      on: "2026-03-01",
      minor: "500000",
    });

    const goodBeforeCommit = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${bp.batch.id}/commit`,
      headers: writeHeaders(owner, `before-commit-${crypto.randomUUID()}`),
      payload: {
        revision: bp.batch.revision,
        inputHash: bp.batch.inputHash,
        openingAnchor: {
          kind: "before",
          day: "2026-03-01",
          minor: "500000",
        },
        expectedAccountRevision: bp.opening.accountRevision,
        acceptOpeningChange: true,
      },
    });
    expect(goodBeforeCommit.statusCode).toBe(200);

    const balRes = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${acc.id}/balance?day=2026-03-05`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(balRes.json().minor).toBe("580000");

    // Verify EN/PL locale parity and presence of day0.opening keys
    assertM3v2Namespaces();
    const enDay0 = loadWebLocaleNamespaces("en").day0 as {
      day0: { opening?: Record<string, unknown> };
    };
    const plDay0 = loadWebLocaleNamespaces("pl").day0 as {
      day0: { opening?: Record<string, unknown> };
    };
    expect(enDay0.day0.opening).toBeDefined();
    expect(plDay0.day0.opening).toBeDefined();

    // Verify OpeningBalance.tsx exists and avoids double-minus delta formatting
    const openingUiSrc = fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../apps/web/src/features/OpeningBalance.tsx",
      ),
      "utf8",
    );
    expect(openingUiSrc).toContain("formatSubtractedDelta");
  });

  it("recalculates published wealth_days on account opening edits, unknown transitions, and import backwards rebase (C2), and exposes unknown progress on dedicated goals & excludes unknown accounts from performance flows (I5)", async () => {
    const owner = await signUpUser("C2I5OpeningOwner");
    const ownerCtx = {
      workspace_id: owner.workspaceId,
      user_id: owner.userId,
      role: "owner" as const,
    };

    // Enable investments_net_worth + goals
    const prefRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(owner, `mod-c2i5-${crypto.randomUUID()}`),
      payload: {
        enabledModules: ["investments_net_worth", "goals"],
      },
    });
    expect(prefRes.statusCode).toBe(200);

    // Create two known private accounts: primary checking + dedicated goal account
    const acc = await createAccount(owner, {
      name: "C2 Checking",
      openingBalanceMinor: "450000",
      openingBalanceOn: "2026-03-01",
      visibility: "private",
    });
    const goalAcc = await createAccount(owner, {
      name: "I5 Dedicated Goal Account",
      openingBalanceMinor: "100000",
      openingBalanceOn: "2026-03-01",
      visibility: "private",
    });

    // Create a dedicated goal pointing at goalAcc while known
    const createGoalRes = await app.inject({
      method: "POST",
      url: "/api/v1/goals",
      headers: writeHeaders(owner, `goal-create-${crypto.randomUUID()}`),
      payload: {
        name: "Emergency Fund",
        targetMinor: "500000",
        currency: "PLN",
        fundingMode: "dedicated_account",
        dedicatedAccountId: goalAcc.id,
        visibility: "private",
      },
    });
    expect(createGoalRes.statusCode).toBe(201);
    const createdGoalId = (createGoalRes.json() as { goal: { id: string } }).goal
      .id;

    // Resolve private scope and publish initial wealth_days (2026-02-15..2026-03-10)
    const privScopeRes = await adminPool.query<{
      workspace_id: string;
      id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT workspace_id, id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid
       LIMIT 1`,
      [owner.workspaceId, owner.userId],
    );
    const privScopeRow = privScopeRes.rows[0]!;
    const privScope = {
      workspace_id: privScopeRow.workspace_id,
      scope_id: privScopeRow.id,
      owner_user_id: privScopeRow.owner_user_id,
      visibility: privScopeRow.visibility,
    };

    const run0 = await backfill(ownerCtx, privScope, "2026-02-15", "2026-03-10", {
      pool: appPool,
      baseCurrency: "PLN",
    });
    await publish(run0, { ctx: ownerCtx, pool: appPool });

    const fetchWealthDay = async (day: string) => {
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/net-worth/history?from=${day}&to=${day}`,
        headers: { cookie: toCookieHeader(owner.jar) },
      });
      expect(res.statusCode).toBe(200);
      return (
        res.json() as {
          days: Array<{
            day: string;
            cashMinor: string;
            isComplete: boolean;
            missing: Array<{ kind: string; reason: string }>;
          }>;
        }
      ).days[0]!;
    };

    // Baseline: 2026-02-20 = 0 (before opening), 2026-03-05 = 550000 (450000 + 100000)
    expect((await fetchWealthDay("2026-02-20")).cashMinor).toBe("0");
    expect((await fetchWealthDay("2026-03-05")).cashMinor).toBe("550000");

    // 1. C2: Edit acc openingBalanceMinor 450000 -> 500000 via PATCH /api/v1/accounts/:id
    const editRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${acc.id}`,
      headers: writeHeaders(owner, `c2-edit-${crypto.randomUUID()}`),
      payload: {
        revision: acc.revision,
        openingBalanceMinor: "500000",
      },
    });
    expect(editRes.statusCode).toBe(200);
    let accRev = (editRes.json() as { account: { revision: string } }).account
      .revision;
    expect((await fetchWealthDay("2026-03-05")).cashMinor).toBe("600000");

    // 2. C2 + I5: Switch goalAcc from known -> unknown -> wealth_days updates AND dedicated goal reports unavailable progress!
    const toUnknownRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${goalAcc.id}`,
      headers: writeHeaders(owner, `i5-unk-${crypto.randomUUID()}`),
      payload: {
        revision: goalAcc.revision,
        openingAnchor: { kind: "unknown" },
      },
    });
    expect(toUnknownRes.statusCode).toBe(200);
    const goalAccUnkRev = (
      toUnknownRes.json() as { account: { revision: string } }
    ).account.revision;

    const dayAfterUnknown = await fetchWealthDay("2026-03-05");
    expect(dayAfterUnknown.cashMinor).toBe("500000");
    expect(dayAfterUnknown.isComplete).toBe(false);
    expect(
      dayAfterUnknown.missing.some(
        (m) => m.reason === "UNKNOWN_OPENING_BALANCE",
      ),
    ).toBe(true);

    // Dedicated goal linked to unknown-opening account MUST explicitly report balanceUnknown: true and null progress (NOT "0")!
    const goalsListRes = await app.inject({
      method: "GET",
      url: "/api/v1/goals?asOf=2026-03-10",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(goalsListRes.statusCode).toBe(200);
    const goalsBody = goalsListRes.json() as {
      summary: {
        unknownBalanceGoalsCount: number;
        totalSavedBaseMinor: string;
      };
      goals: Array<{
        id: string;
        balanceUnknown: boolean;
        savedBaseMinor: string | null;
        remainingBaseMinor: string | null;
        progressBps: number | null;
        paceMonthlyBaseMinor: string | null;
        requiredMonthlyBaseMinor: string | null;
        etaMonths: number | null;
        status: string | null;
      }>;
    };
    expect(goalsBody.summary.unknownBalanceGoalsCount).toBe(1);
    const unknownGoal = goalsBody.goals.find((g) => g.id === createdGoalId)!;
    expect(unknownGoal.balanceUnknown).toBe(true);
    expect(unknownGoal.savedBaseMinor).toBeNull();
    expect(unknownGoal.remainingBaseMinor).toBeNull();
    expect(unknownGoal.progressBps).toBeNull();
    expect(unknownGoal.paceMonthlyBaseMinor).toBeNull();
    expect(unknownGoal.requiredMonthlyBaseMinor).toBeNull();
    expect(unknownGoal.etaMonths).toBeNull();
    expect(unknownGoal.status).toBeNull();

    // I5: Post an ordinary transaction on the unknown-opening account -> performance flow query MUST exclude it!
    const unknownAccTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(owner, `i5-tx-${crypto.randomUUID()}`),
      payload: {
        accountId: goalAcc.id,
        bookedOn: "2026-03-05",
        amountMinor: "25000",
        payee: "Deposit on unknown account",
        title: "Should be excluded from performance flows",
      },
    });
    expect(unknownAccTxRes.statusCode).toBe(201);

    const perfRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?from=2026-03-01&to=2026-03-10",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(perfRes.statusCode).toBe(200);
    expect(
      (perfRes.json() as { externalFlowsCount: number }).externalFlowsCount,
    ).toBe(0);

    // 3. C2: Resolve goalAcc back unknown -> known (openingBalanceMinor = 100000 on 2026-03-01) -> wealth_days & goal recover!
    const backKnownRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/accounts/${goalAcc.id}`,
      headers: writeHeaders(owner, `i5-known-${crypto.randomUUID()}`),
      payload: {
        revision: goalAccUnkRev,
        openingState: "known",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-03-01",
      },
    });
    expect(backKnownRes.statusCode).toBe(200);
    const dayAfterKnown = await fetchWealthDay("2026-03-05");
    expect(dayAfterKnown.cashMinor).toBe("625000"); // 500000 + 100000 + 25000
    expect(dayAfterKnown.isComplete).toBe(true);

    const goalsKnownRes = await app.inject({
      method: "GET",
      url: "/api/v1/goals?asOf=2026-03-10",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(goalsKnownRes.statusCode).toBe(200);
    const goalsKnownBody = goalsKnownRes.json() as typeof goalsBody;
    expect(goalsKnownBody.summary.unknownBalanceGoalsCount).toBe(0);
    const knownGoal = goalsKnownBody.goals.find((g) => g.id === createdGoalId)!;
    expect(knownGoal.balanceUnknown).toBe(false);
    expect(knownGoal.savedBaseMinor).toBe("125000");

    // 4. C2: Import older +500.00 PLN transaction on 2026-02-15 into acc -> triggers backwards rebase
    //    (opening_balance_on: 2026-03-01 -> 2026-02-15, opening_balance_minor: 500000 -> 450000)
    //    and atomically updates published wealth_days on 2026-02-15..2026-02-28!
    const olderCsv = makeMbankCsv([
      { day: "2026-02-15", desc: "Starszy przelew", amountPln: "500,00" },
    ]);
    const olderPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(owner),
      payload: {
        accountId: acc.id,
        fileBase64: toBase64(olderCsv),
      },
    });
    expect(olderPreviewRes.statusCode).toBe(200);
    const olderPreview = olderPreviewRes.json() as {
      batch: { id: string; revision: string; inputHash: string };
      opening: { accountRevision: string; mode: string; changed: boolean };
    };
    expect(olderPreview.opening.mode).toBe("rebase_backward");
    expect(olderPreview.opening.changed).toBe(true);
    expect(olderPreview.opening.accountRevision).toBe(accRev);

    const olderCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${olderPreview.batch.id}/commit`,
      headers: writeHeaders(owner, `c2-imp-rebase-${crypto.randomUUID()}`),
      payload: {
        revision: olderPreview.batch.revision,
        inputHash: olderPreview.batch.inputHash,
        expectedAccountRevision: olderPreview.opening.accountRevision,
        acceptOpeningChange: true,
      },
    });
    expect(olderCommitRes.statusCode).toBe(200);

    // 2026-02-20 MUST now reflect rebased acc balance = 450000 (opening) + 50000 (2026-02-15 tx) = 500000!
    // And 2026-03-05 MUST remain 625000 (500000 + 125000)!
    expect((await fetchWealthDay("2026-02-20")).cashMinor).toBe("500000");
    expect((await fetchWealthDay("2026-03-05")).cashMinor).toBe("625000");
  }, 60_000);
});
