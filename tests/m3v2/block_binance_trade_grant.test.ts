import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertReadOnly,
  type Ctx,
  ForbiddenError,
} from "../../packages/core/src/index.js";
import {
  BINANCE_ALLOWED_HOSTS,
  BINANCE_ALLOWED_PATH_PREFIXES,
  binanceProvider,
  BROKER_REGISTRY_ENTRIES,
  brokerProviders,
  createBrokerTransport,
} from "../../packages/providers/src/index.js";
import { checkBroker } from "./brokerGate.js";

const FIXTURE_PATH = path.resolve(
  process.cwd(),
  "tests/fixtures/m3v2/binance.json",
);

const CTX: Ctx = {
  workspace_id: "00000000-0000-4000-8000-000000000001",
  user_id: "00000000-0000-4000-8000-000000000002",
  role: "owner",
};

describe("M3v2-47 · Binance Spot connector", () => {
  it("distinguishes 2 symbols sharing local trade ID 42 (uniqueFills=2), preserves 1n atom BNB fee, blocks Spot trade grant or missing apiRestrictions, passes checkBroker, and stays file-only", async () => {
    const fixture = JSON.parse(await fs.readFile(FIXTURE_PATH, "utf8")) as {
      apiRestrictions: Record<string, unknown>;
      tradesBySymbol: Record<string, unknown[]>;
    };

    const makeFetch =
      (overrideRestrictions?: Record<string, unknown> | null): typeof fetch =>
      async (input) => {
        const url = String(input);
        if (url.includes("/sapi/v1/account/apiRestrictions")) {
          if (overrideRestrictions === null) {
            return new Response("forbidden", { status: 403 });
          }
          return new Response(
            JSON.stringify(overrideRestrictions ?? fixture.apiRestrictions),
            { status: 200 },
          );
        }
        if (url.includes("/api/v3/myTrades")) {
          const parsed = new URL(url);
          const sym = parsed.searchParams.get("symbol") ?? "";
          return new Response(
            JSON.stringify(fixture.tradesBySymbol[sym] ?? []),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      };

    const transport = createBrokerTransport({
      provider: "binance",
      allowedHosts: BINANCE_ALLOWED_HOSTS,
      allowedPathPrefixes: BINANCE_ALLOWED_PATH_PREFIXES,
      fetchImpl: makeFetch(),
    });
    const provider = binanceProvider(transport, {
      symbols: ["BTCUSDT", "ETHUSDT"],
    });
    const secret = new TextEncoder().encode("BIN_KEY:BIN_SECRET");
    const ref = await provider.connect(CTX, { method: "api", secret });
    const proof = await provider.verifyPermissions(CTX, ref);
    assertReadOnly(proof, {
      expectedRef: ref,
      requiredAccounts: ["BINANCE-SPOT"],
    });

    const page = await provider.pullEvents(
      CTX,
      ref,
      "BINANCE-SPOT",
      { from: "2026-01-01", to: "2026-12-31" },
      null,
    );
    const fills = page.rows.filter((r) => r.kind === "fill");
    const uniqueFills = new Set(fills.map((f) => f.externalId)).size;
    expect(uniqueFills).toBe(2);
    expect(fills[0]?.fee?.asset).toBe("BNB");
    expect(fills[0]?.fee?.qty.atoms).toBe(1n);

    // Spot trade enabled -> rejected by assertReadOnly
    const tradeEnabledTransport = createBrokerTransport({
      provider: "binance",
      allowedHosts: BINANCE_ALLOWED_HOSTS,
      allowedPathPrefixes: BINANCE_ALLOWED_PATH_PREFIXES,
      fetchImpl: makeFetch({
        ...fixture.apiRestrictions,
        enableSpotAndMarginTrading: true,
      }),
    });
    const tradeEnabledProvider = binanceProvider(tradeEnabledTransport, {
      symbols: ["BTCUSDT"],
    });
    const teRef = await tradeEnabledProvider.connect(CTX, { method: "api", secret });
    const teProof = await tradeEnabledProvider.verifyPermissions(CTX, teRef);
    expect(() => assertReadOnly(teProof)).toThrow(ForbiddenError);

    // Missing apiRestrictions (403) -> rejects before activation
    const missingTransport = createBrokerTransport({
      provider: "binance",
      allowedHosts: BINANCE_ALLOWED_HOSTS,
      allowedPathPrefixes: BINANCE_ALLOWED_PATH_PREFIXES,
      fetchImpl: makeFetch(null),
    });
    const missingProvider = binanceProvider(missingTransport, {
      symbols: ["BTCUSDT"],
    });
    const mRef = await missingProvider.connect(CTX, { method: "api", secret });
    await expect(
      missingProvider.verifyPermissions(CTX, mRef),
    ).rejects.toThrow();

    // Shared checkBroker gate
    await checkBroker(provider, FIXTURE_PATH, {
      createWithTransport: (t) =>
        binanceProvider(t, { symbols: ["BTCUSDT", "ETHUSDT"] }),
      allowedHosts: BINANCE_ALLOWED_HOSTS,
      allowedPathPrefixes: BINANCE_ALLOWED_PATH_PREFIXES,
    });

    expect(brokerProviders.has("binance")).toBe(false);
    expect(BROKER_REGISTRY_ENTRIES.binance?.status).toBe("file-only");
  });
});
