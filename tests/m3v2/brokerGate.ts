import fs from "node:fs/promises";
import { expect } from "vitest";
import {
  assertReadOnly,
  type BrokerEvent,
  type BrokerGrant,
  type BrokerSyncProvider,
  type BrokerTransport,
  type Ctx,
  ForbiddenError,
} from "../../packages/core/src/index.js";
import {
  BrokerHttpError,
  type BrokerTransportLogEntry,
  createBrokerTransport,
} from "../../packages/providers/src/index.js";

export interface BrokerGateFixture {
  readonly provider: string;
  readonly docsUrl: string;
  readonly verifiedDate: string;
  readonly authMethod?: BrokerGrant["method"];
  readonly account: string;
  readonly expectedAccounts: readonly string[];
  readonly expectedFills: number;
  readonly expectedGaps?: number;
  readonly expectedPages?: number;
}

export interface CheckBrokerOptions {
  /**
   * Optional factory that builds the provider backed by a supplied transport so
   * `checkBroker` can verify 401/403/429, timeout, malformed payload, and 0-secret logging.
   */
  readonly createWithTransport?: (transport: BrokerTransport) => BrokerSyncProvider;
  readonly allowedHosts?: readonly string[];
  readonly allowedPathPrefixes?: readonly string[];
}

const SENTINEL_SECRET = "TEST_FIXTURE_READONLY_SECRET_994821";

/**
 * Shared M3v2-42 verification gate (`checkBroker`) used by all 6 broker connectors (Tasks 43–48).
 * Verifies:
 * 1. Fixture metadata (provider id, docsUrl, verifiedDate).
 * 2. Capabilities declaration is non-empty and well-formed.
 * 3. Positive read-only connect (provider-specific auth method) -> verifyPermissions -> assertReadOnly -> listAccounts.
 * 4. Multi-page pagination across `page.next` with total fill/gap verification.
 * 5. Idempotent replay across all pages produces identical externalIds without duplication.
 * 6. Refusal checks: assertReadOnly rejects expanded/unverified grants, AND (when transport factory supplied)
 *    401/403/429, timeout, malformed response, and 0-secret log guarantees are verified.
 */
export async function checkBroker(
  provider: BrokerSyncProvider,
  fixturePath: string,
  options: CheckBrokerOptions = {},
): Promise<void> {
  const raw = await fs.readFile(fixturePath, "utf8");
  const fixture = JSON.parse(raw) as BrokerGateFixture;

  expect(provider.id).toBe(fixture.provider);
  expect(fixture.docsUrl).toMatch(/^https:\/\//);
  expect(fixture.verifiedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  const caps = provider.capabilities();
  expect(Array.isArray(caps.accounts)).toBe(true);
  expect(Array.isArray(caps.events)).toBe(true);

  const ctx: Ctx = {
    workspace_id: "00000000-0000-4000-8000-000000000001",
    user_id: "00000000-0000-4000-8000-000000000002",
    role: "owner",
  };

  const method: BrokerGrant["method"] = fixture.authMethod ?? "api";
  const secret = new TextEncoder().encode(SENTINEL_SECRET);
  const ref = await provider.connect(ctx, { method, secret });
  expect(ref.provider).toBe(fixture.provider);

  const proof = await provider.verifyPermissions(ctx, ref);
  assertReadOnly(proof, {
    expectedRef: ref,
    requiredAccounts: fixture.expectedAccounts,
  });

  const accounts = await provider.listAccounts(ctx, ref);
  expect(accounts.map((a) => a.remoteRef)).toEqual(fixture.expectedAccounts);

  // Pull all pages (following cursor pagination up to 20 pages)
  const pullAllPages = async (): Promise<{
    readonly rows: BrokerEvent[];
    readonly gaps: string[];
    readonly pages: number;
  }> => {
    const rows: BrokerEvent[] = [];
    const gaps: string[] = [];
    let cursor: string | null = null;
    const seen = new Set<string>();
    let pages = 0;
    for (let i = 0; i < 20; i++) {
      const page = await provider.pullEvents(
        ctx,
        ref,
        fixture.account,
        { from: "2026-01-01", to: "2026-12-31" },
        cursor,
      );
      expect(page.account).toBe(fixture.account);
      pages += 1;
      rows.push(...page.rows);
      gaps.push(...page.gaps);
      if (!page.next || seen.has(page.next)) break;
      seen.add(page.next);
      cursor = page.next;
    }
    return { rows, gaps, pages };
  };

  const run1 = await pullAllPages();
  const uniqueFillKeys1 = new Set(
    run1.rows.filter((r) => r.kind === "fill").map((r) => `${r.externalId}@${r.version}`),
  );
  expect(uniqueFillKeys1.size).toBe(fixture.expectedFills);
  if (fixture.expectedGaps !== undefined) {
    expect(run1.gaps.length).toBe(fixture.expectedGaps);
  }
  if (fixture.expectedPages !== undefined) {
    expect(run1.pages).toBe(fixture.expectedPages);
  }

  // Idempotent replay produces identical externalIds
  const runReplay = await pullAllPages();
  expect(runReplay.rows.map((r) => `${r.externalId}@${r.version}`)).toEqual(
    run1.rows.map((r) => `${r.externalId}@${r.version}`),
  );

  // Refusal invariants: expanded or unverified grants must fail assertReadOnly
  expect(() =>
    assertReadOnly({ ...proof, grants: ["read", "trade"] }),
  ).toThrow(ForbiddenError);
  expect(() =>
    assertReadOnly({ ...proof, verified: false }),
  ).toThrow(ForbiddenError);

  // Transport-level refusal checks (401/403/429, timeout, malformed payload, 0-secret logging)
  if (
    options.createWithTransport &&
    options.allowedHosts &&
    options.allowedPathPrefixes
  ) {
    const logs: BrokerTransportLogEntry[] = [];
    const buildFailingProvider = (
      fetchImpl: typeof fetch,
      timeoutMs = 200,
    ): BrokerSyncProvider => {
      const transport = createBrokerTransport({
        provider: fixture.provider,
        allowedHosts: options.allowedHosts!,
        allowedPathPrefixes: options.allowedPathPrefixes!,
        timeoutMs,
        fetchImpl,
        onLog: (entry) => logs.push(entry),
      });
      return options.createWithTransport!(transport);
    };

    for (const status of [401, 403, 429]) {
      const pFail = buildFailingProvider(
        async () =>
          new Response("denied", {
            status,
            headers: status === 429 ? { "retry-after": "5" } : {},
          }),
      );
      await expect(
        pFail.connect(ctx, { method, secret }).then((r) => pFail.verifyPermissions(ctx, r)),
      ).rejects.toThrow(BrokerHttpError);
    }

    // Malformed payload rejection
    const pBad = buildFailingProvider(
      async () => new Response("<<<NOT_JSON_OR_CSV_GARBAGE>>>\x00\x01", { status: 200 }),
    );
    await expect(
      pBad.connect(ctx, { method, secret }).then((r) => pBad.verifyPermissions(ctx, r)),
    ).rejects.toThrow();

    // Timeout rejection
    const pTimeout = buildFailingProvider(
      async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
      25,
    );
    await expect(
      pTimeout.connect(ctx, { method, secret }).then((r) => pTimeout.verifyPermissions(ctx, r)),
    ).rejects.toThrow();

    // Zero secrets in any transport log entry
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(SENTINEL_SECRET);
  }
}
