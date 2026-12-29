import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertReadOnly,
  type Ctx,
  ForbiddenError,
} from "../../packages/core/src/index.js";
import {
  BROKER_REGISTRY_ENTRIES,
  brokerProviders,
  BYBIT_ALLOWED_HOSTS,
  BYBIT_ALLOWED_PATH_PREFIXES,
  bybitProvider,
  createBrokerTransport,
} from "../../packages/providers/src/index.js";
import { checkBroker } from "./brokerGate.js";

const FIXTURE_PATH = path.resolve(
  process.cwd(),
  "tests/fixtures/m3v2/bybit.json",
);

const CTX: Ctx = {
  workspace_id: "00000000-0000-4000-8000-000000000001",
  user_id: "00000000-0000-4000-8000-000000000002",
  role: "owner",
};

describe("M3v2-48 · Bybit V5 connector", () => {
  it("restricts execution mapping to Spot + flags derivative as gap ([fills, gaps] = [1, 1]), rejects readOnly=0 or conflicting grants, passes checkBroker, and stays file-only", async () => {
    const fixture = JSON.parse(await fs.readFile(FIXTURE_PATH, "utf8")) as {
      apiKeyInfo: Record<string, unknown>;
      executions: Record<string, unknown>;
    };

    const makeFetch =
      (overrideKeyInfo?: Record<string, unknown>): typeof fetch =>
      async (input) => {
        const url = String(input);
        if (url.includes("/v5/user/query-api")) {
          return new Response(
            JSON.stringify(overrideKeyInfo ?? fixture.apiKeyInfo),
            { status: 200 },
          );
        }
        if (url.includes("/v5/execution/list")) {
          return new Response(JSON.stringify(fixture.executions), {
            status: 200,
          });
        }
        return new Response("not found", { status: 404 });
      };

    const transport = createBrokerTransport({
      provider: "bybit",
      allowedHosts: BYBIT_ALLOWED_HOSTS,
      allowedPathPrefixes: BYBIT_ALLOWED_PATH_PREFIXES,
      fetchImpl: makeFetch(),
    });
    const provider = bybitProvider(transport);
    const secret = new TextEncoder().encode("BYB_KEY:BYB_SECRET");
    const ref = await provider.connect(CTX, { method: "api", secret });
    const proof = await provider.verifyPermissions(CTX, ref);
    assertReadOnly(proof, {
      expectedRef: ref,
      requiredAccounts: ["BYBIT-UID-99"],
    });

    const page = await provider.pullEvents(
      CTX,
      ref,
      "BYBIT-UID-99",
      { from: "2026-01-01", to: "2026-12-31" },
      null,
    );
    const fills = page.rows.filter((r) => r.kind === "fill").length;
    const gaps = page.gaps.length;
    expect([fills, gaps]).toEqual([1, 1]);

    // readOnly=0 OR conflicting Withdraw permission -> rejected by assertReadOnly
    for (const badInfo of [
      {
        retCode: 0,
        result: {
          userID: "BYBIT-UID-99",
          readOnly: 0,
          permissions: { Spot: ["SpotTrade"] },
        },
      },
      {
        retCode: 0,
        result: {
          userID: "BYBIT-UID-99",
          readOnly: 1,
          permissions: { Wallet: ["Withdraw"] },
        },
      },
    ]) {
      const badTransport = createBrokerTransport({
        provider: "bybit",
        allowedHosts: BYBIT_ALLOWED_HOSTS,
        allowedPathPrefixes: BYBIT_ALLOWED_PATH_PREFIXES,
        fetchImpl: makeFetch(badInfo),
      });
      const badProvider = bybitProvider(badTransport);
      const badRef = await badProvider.connect(CTX, { method: "api", secret });
      const badProof = await badProvider.verifyPermissions(CTX, badRef);
      expect(() => assertReadOnly(badProof)).toThrow(ForbiddenError);
    }

    // Shared checkBroker gate
    await checkBroker(provider, FIXTURE_PATH, {
      createWithTransport: (t) => bybitProvider(t),
      allowedHosts: BYBIT_ALLOWED_HOSTS,
      allowedPathPrefixes: BYBIT_ALLOWED_PATH_PREFIXES,
    });

    expect(brokerProviders.has("bybit")).toBe(false);
    expect(BROKER_REGISTRY_ENTRIES.bybit?.status).toBe("file-only");
  });
});
