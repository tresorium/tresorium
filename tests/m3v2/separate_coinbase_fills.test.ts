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
  COINBASE_ALLOWED_HOSTS,
  COINBASE_ALLOWED_PATH_PREFIXES,
  coinbaseProvider,
  createBrokerTransport,
} from "../../packages/providers/src/index.js";
import { checkBroker } from "./brokerGate.js";

const FIXTURE_PATH = path.resolve(
  process.cwd(),
  "tests/fixtures/m3v2/coinbase.json",
);

const CTX: Ctx = {
  workspace_id: "00000000-0000-4000-8000-000000000001",
  user_id: "00000000-0000-4000-8000-000000000002",
  role: "owner",
};

describe("M3v2-46 · Coinbase Advanced Trade connector", () => {
  it("separates 2 fills of 1 order across 2 cursor pages (fills=2, replay 0 new), blocks trade/transfer grants, passes checkBroker, and stays file-only", async () => {
    const fixture = JSON.parse(await fs.readFile(FIXTURE_PATH, "utf8")) as {
      keyPermissions: Record<string, unknown>;
      pages: { page1: Record<string, unknown>; page2: Record<string, unknown> };
    };

    const makeFetch =
      (overridePerms?: Record<string, unknown>): typeof fetch =>
      async (input) => {
        const url = String(input);
        if (url.includes("/key_permissions")) {
          return new Response(
            JSON.stringify(overridePerms ?? fixture.keyPermissions),
            { status: 200 },
          );
        }
        if (url.includes("cursor=cb-cur-2")) {
          return new Response(JSON.stringify(fixture.pages.page2), {
            status: 200,
          });
        }
        if (url.includes("/orders/historical/fills")) {
          return new Response(JSON.stringify(fixture.pages.page1), {
            status: 200,
          });
        }
        return new Response("not found", { status: 404 });
      };

    const transport = createBrokerTransport({
      provider: "coinbase",
      allowedHosts: COINBASE_ALLOWED_HOSTS,
      allowedPathPrefixes: COINBASE_ALLOWED_PATH_PREFIXES,
      fetchImpl: makeFetch(),
    });
    const provider = coinbaseProvider(transport);
    const secret = new TextEncoder().encode("CB_KEY_NAME:CB_PRIVATE_PEM");
    const ref = await provider.connect(CTX, { method: "api", secret });
    const proof = await provider.verifyPermissions(CTX, ref);
    assertReadOnly(proof, {
      expectedRef: ref,
      requiredAccounts: ["CB-PORTFOLIO-1"],
    });

    const p1 = await provider.pullEvents(
      CTX,
      ref,
      "CB-PORTFOLIO-1",
      { from: "2026-01-01", to: "2026-12-31" },
      null,
    );
    expect(p1.next).toBe("cb-cur-2");
    const p2 = await provider.pullEvents(
      CTX,
      ref,
      "CB-PORTFOLIO-1",
      { from: "2026-01-01", to: "2026-12-31" },
      p1.next,
    );
    expect(p2.next).toBeNull();
    const fills = [...p1.rows, ...p2.rows].filter((r) => r.kind === "fill");
    expect(fills).toHaveLength(2);
    expect(new Set(fills.map((f) => f.externalId)).size).toBe(2);

    // Trade or transfer grant -> rejected by assertReadOnly
    for (const badPerms of [
      { ...fixture.keyPermissions, can_trade: true },
      { ...fixture.keyPermissions, can_transfer: true },
    ]) {
      const badTransport = createBrokerTransport({
        provider: "coinbase",
        allowedHosts: COINBASE_ALLOWED_HOSTS,
        allowedPathPrefixes: COINBASE_ALLOWED_PATH_PREFIXES,
        fetchImpl: makeFetch(badPerms),
      });
      const badProvider = coinbaseProvider(badTransport);
      const badRef = await badProvider.connect(CTX, { method: "api", secret });
      const badProof = await badProvider.verifyPermissions(CTX, badRef);
      expect(() => assertReadOnly(badProof)).toThrow(ForbiddenError);
    }

    // Shared checkBroker gate
    await checkBroker(provider, FIXTURE_PATH, {
      createWithTransport: (t) => coinbaseProvider(t),
      allowedHosts: COINBASE_ALLOWED_HOSTS,
      allowedPathPrefixes: COINBASE_ALLOWED_PATH_PREFIXES,
    });

    expect(brokerProviders.has("coinbase")).toBe(false);
    expect(BROKER_REGISTRY_ENTRIES.coinbase?.status).toBe("file-only");
  });
});
