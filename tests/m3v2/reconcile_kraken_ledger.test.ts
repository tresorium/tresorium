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
  createBrokerTransport,
  KRAKEN_ALLOWED_HOSTS,
  KRAKEN_ALLOWED_PATH_PREFIXES,
  krakenProvider,
} from "../../packages/providers/src/index.js";
import { checkBroker } from "./brokerGate.js";

const FIXTURE_PATH = path.resolve(
  process.cwd(),
  "tests/fixtures/m3v2/kraken.json",
);

const CTX: Ctx = {
  workspace_id: "00000000-0000-4000-8000-000000000001",
  user_id: "00000000-0000-4000-8000-000000000002",
  role: "owner",
};

describe("M3v2-45 · Kraken connector", () => {
  it("reconciles fill + matching ledger entry to 1 trade with 5n atoms fee once, blocks withdraw grant (403) before history pull, flags staking gap, passes checkBroker, and stays file-only", async () => {
    const fixture = JSON.parse(await fs.readFile(FIXTURE_PATH, "utf8")) as {
      apiKeyInfo: Record<string, unknown>;
      tradesHistory: Record<string, unknown>;
      ledgers: Record<string, unknown>;
    };

    const makeFetch =
      (overrideKeyInfo?: Record<string, unknown>, onHistory?: () => void): typeof fetch =>
      async (input) => {
        const url = String(input);
        if (url.includes("/GetApiKeyInfo")) {
          return new Response(
            JSON.stringify(overrideKeyInfo ?? fixture.apiKeyInfo),
            { status: 200 },
          );
        }
        if (url.includes("/TradesHistory")) {
          onHistory?.();
          return new Response(JSON.stringify(fixture.tradesHistory), {
            status: 200,
          });
        }
        if (url.includes("/Ledgers")) {
          onHistory?.();
          return new Response(JSON.stringify(fixture.ledgers), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

    const transport = createBrokerTransport({
      provider: "kraken",
      allowedHosts: KRAKEN_ALLOWED_HOSTS,
      allowedPathPrefixes: KRAKEN_ALLOWED_PATH_PREFIXES,
      fetchImpl: makeFetch(),
    });
    const provider = krakenProvider(transport);
    const secret = new TextEncoder().encode("KRK_KEY:KRK_SECRET");
    const ref = await provider.connect(CTX, { method: "api", secret });
    const proof = await provider.verifyPermissions(CTX, ref);
    assertReadOnly(proof, {
      expectedRef: ref,
      requiredAccounts: ["KRAKEN-MAIN"],
    });

    const page = await provider.pullEvents(
      CTX,
      ref,
      "KRAKEN-MAIN",
      { from: "2026-01-01", to: "2026-12-31" },
      null,
    );
    const trades = page.rows.filter((r) => r.kind === "fill");
    expect(trades).toHaveLength(1);
    expect(trades[0]?.fee?.qty.atoms).toBe(5n);
    expect(trades[0]?.fee?.asset).toBe("XXBT");
    expect(page.gaps).toHaveLength(1);
    expect(page.gaps[0]).toContain("staking");

    // Withdraw grant (both live kebab-case & legacy underscore) -> ForbiddenError (403) BEFORE any history pull!
    for (const badPerms of [
      ["query-funds", "withdraw-funds"],
      ["query-funds", "modify-trades"],
      ["query_funds", "withdraw_funds"],
    ]) {
      let historyCalled = false;
      const withdrawTransport = createBrokerTransport({
        provider: "kraken",
        allowedHosts: KRAKEN_ALLOWED_HOSTS,
        allowedPathPrefixes: KRAKEN_ALLOWED_PATH_PREFIXES,
        fetchImpl: makeFetch(
          {
            error: [],
            result: {
              api_key_name: "Tresorium-Write-Test",
              permissions: badPerms,
            },
          },
          () => {
            historyCalled = true;
          },
        ),
      });
      const withdrawProvider = krakenProvider(withdrawTransport);
      const wRef = await withdrawProvider.connect(CTX, { method: "api", secret });
      const wProof = await withdrawProvider.verifyPermissions(CTX, wRef);
      expect(() => assertReadOnly(wProof)).toThrow(ForbiddenError);
      expect(historyCalled).toBe(false);
    }

    // Live Kraken kebab-case permissions + Balance positions/fiat split + monotonic nonce
    const liveSchemaTransport = createBrokerTransport({
      provider: "kraken",
      allowedHosts: KRAKEN_ALLOWED_HOSTS,
      allowedPathPrefixes: KRAKEN_ALLOWED_PATH_PREFIXES,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/GetApiKeyInfo")) {
          return new Response(
            JSON.stringify({
              error: [],
              result: {
                api_key_name: "Tresorium-ReadOnly",
                permissions: [
                  "query-funds",
                  "query-open-trades",
                  "query-closed-trades",
                  "query-ledger",
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes("/Balance")) {
          return new Response(
            JSON.stringify({
              error: [],
              result: {
                XXBT: "0.05000000",
                ZEUR: "123.45",
                ZUSD: "0.0000",
              },
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    const liveSchemaProvider = krakenProvider(liveSchemaTransport);
    const liveRef = await liveSchemaProvider.connect(CTX, {
      method: "api",
      secret,
    });
    const liveProof = await liveSchemaProvider.verifyPermissions(CTX, liveRef);
    assertReadOnly(liveProof, {
      expectedRef: liveRef,
      requiredAccounts: ["KRAKEN-MAIN"],
    });
    const positions = await liveSchemaProvider.pullPositions(
      CTX,
      liveRef,
      "KRAKEN-MAIN",
    );
    expect(positions).toHaveLength(1);
    expect(positions[0]?.instrument).toBe("BTC");
    expect(positions[0]?.qty.atoms).toBe(5_000_000n);
    const balances = await liveSchemaProvider.pullBalances(
      CTX,
      liveRef,
      "KRAKEN-MAIN",
    );
    expect(balances).toHaveLength(1);
    expect(balances[0]?.amount).toEqual({ minor: 12345n, currency: "EUR" });

    // Shared checkBroker gate
    await checkBroker(provider, FIXTURE_PATH, {
      createWithTransport: (t) => krakenProvider(t),
      allowedHosts: KRAKEN_ALLOWED_HOSTS,
      allowedPathPrefixes: KRAKEN_ALLOWED_PATH_PREFIXES,
    });

    // Kraken passed live controlled read-only trial on api.kraken.com (2026-12-29)
    expect(brokerProviders.has("kraken")).toBe(true);
    expect(BROKER_REGISTRY_ENTRIES.kraken?.status).toBe("active");
    expect(BROKER_REGISTRY_ENTRIES.kraken?.liveTrialPassed).toBe(true);
  });
});
