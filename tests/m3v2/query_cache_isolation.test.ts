import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  clearFinancialQueryCache,
  createTresoriumQueryClient,
  financialQueryKey,
  STALE_TIME_MS,
} from "../../apps/web/src/queryClient.js";
import { emitSessionClear } from "../../apps/web/src/sessionBus.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("Task 2: Memory-Only TanStack Query v5 Cache & SW Manifest", () => {
  it("scopes every financial query key by userId, workspaceId, and view", () => {
    const keyA = financialQueryKey(
      { userId: "user-1", workspaceId: "ws-1", view: "all" },
      "dashboard-summary",
      { from: "2026-12-01", to: "2027-01-01" },
    );
    const keyB = financialQueryKey(
      { userId: "user-1", workspaceId: "ws-1", view: "mine" },
      "dashboard-summary",
      { from: "2026-12-01", to: "2027-01-01" },
    );
    const keyC = financialQueryKey(
      { userId: "user-2", workspaceId: "ws-1", view: "all" },
      "dashboard-summary",
      { from: "2026-12-01", to: "2027-01-01" },
    );

    expect(keyA.slice(0, 4)).toEqual([
      "financial",
      "user-1",
      "ws-1",
      "all",
    ]);
    expect(keyA).not.toEqual(keyB);
    expect(keyA).not.toEqual(keyC);
    expect(STALE_TIME_MS.liveBalance).toBeLessThanOrEqual(
      STALE_TIME_MS.summary,
    );
    expect(STALE_TIME_MS.summary).toBeLessThanOrEqual(STALE_TIME_MS.reference);
  });

  it("Review Focus #1: discards in-flight responses when cache is cleared mid-flight across scope/session switch", async () => {
    const client = createTresoriumQueryClient();
    const key = financialQueryKey(
      { userId: "user-a", workspaceId: "ws-a", view: "all" },
      "dashboard-summary",
    );

    let resolveFetch!: (value: { totalMinor: string }) => void;
    const inflight = client
      .fetchQuery({
        queryKey: key,
        queryFn: ({ signal }) =>
          new Promise<{ totalMinor: string }>((resolve, reject) => {
            signal.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
            resolveFetch = resolve;
          }),
      })
      .catch(() => null);

    // Clear cache synchronously before the prior-scope network response arrives
    clearFinancialQueryCache(client);

    // Late arrival from prior scope must NEVER hydrate cache
    resolveFetch({ totalMinor: "999999" });
    await inflight;

    expect(client.getQueryData(key)).toBeUndefined();
    expect(client.getQueryCache().getAll()).toHaveLength(0);
  });

  it("clears the singleton query cache synchronously on clearSessionInternal", async () => {
    const { queryClient } = await import("../../apps/web/src/queryClient.js");
    const key = financialQueryKey(
      { userId: "user-a", workspaceId: "ws-a", view: "ours" },
      "accounts",
    );
    queryClient.setQueryData(key, [{ id: "acc-1" }]);
    expect(queryClient.getQueryData(key)).toBeDefined();

    emitSessionClear("workspace-switch");

    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);

    // Verify session.ts delegates clearSessionInternal to emitSessionClear
    const sessionSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/session.ts"),
      "utf8",
    );
    expect(sessionSrc).toContain("emitSessionClear(reason)");
  });

  it("derives SW precache assets from an explicit build manifest without caching authenticated APIs", () => {
    const swSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/public/sw.js"),
      "utf8",
    );
    expect(swSrc).toContain("__TRESORIUM_PRECACHE_MANIFEST__");
    expect(swSrc).toContain("/api/");
    expect(swSrc).toContain("/auth/");
    expect(swSrc).toContain("/export");
    expect(swSrc).toMatch(/woff2/);
    expect(swSrc).toMatch(/webp/);
  });
});
