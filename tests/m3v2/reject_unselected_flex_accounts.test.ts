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
  IBKR_ALLOWED_HOSTS,
  IBKR_ALLOWED_PATH_PREFIXES,
  ibkrProvider,
} from "../../packages/providers/src/index.js";
import { checkBroker } from "./brokerGate.js";

const FIXTURE_PATH = path.resolve(
  process.cwd(),
  "tests/fixtures/m3v2/ibkr.json",
);

const CTX: Ctx = {
  workspace_id: "00000000-0000-4000-8000-000000000001",
  user_id: "00000000-0000-4000-8000-000000000002",
  role: "owner",
};

describe("M3v2-43 · IBKR Flex connector", () => {
  it("filters A+B Flex CSV report strictly to selected account A, handles 2 pending polling states, maps 1 fill + 1 dividend + 150n fee, passes checkBroker, and stays file-only in public registry", async () => {
    const fixture = JSON.parse(await fs.readFile(FIXTURE_PATH, "utf8")) as {
      sendRequestXml: string;
      pendingXml: string;
      statementCsv: string;
    };

    let pollCount = 0;
    const logs: unknown[] = [];
    const makeFetch = (): typeof fetch => {
      pollCount = 0;
      return async (input) => {
        const url = String(input);
        if (url.includes("/SendRequest")) {
          return new Response(fixture.sendRequestXml, { status: 200 });
        }
        if (url.includes("/GetStatement")) {
          pollCount += 1;
          if (pollCount <= 2) {
            return new Response(fixture.pendingXml, { status: 200 });
          }
          return new Response(fixture.statementCsv, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };
    };

    const transport = createBrokerTransport({
      provider: "ibkr",
      allowedHosts: IBKR_ALLOWED_HOSTS,
      allowedPathPrefixes: IBKR_ALLOWED_PATH_PREFIXES,
      fetchImpl: makeFetch(),
      onLog: (e) => logs.push(e),
    });

    const provider = ibkrProvider(transport, {
      selectedAccounts: ["A"],
      pollDelayMs: 0,
    });

    const secret = new TextEncoder().encode("IBKR_FLEX_TOKEN_777:QUERY_12345");
    const ref = await provider.connect(CTX, { method: "report", secret });
    const proof = await provider.verifyPermissions(CTX, ref);
    assertReadOnly(proof, { expectedRef: ref, requiredAccounts: ["A"] });

    const accounts = await provider.listAccounts(CTX, ref);
    expect(accounts.map((a) => a.remoteRef)).toEqual(["A"]);

    const page = await provider.pullEvents(
      CTX,
      ref,
      "A",
      { from: "2026-01-01", to: "2026-12-31" },
      null,
    );
    expect(pollCount).toBeGreaterThanOrEqual(3);
    const fills = page.rows.filter((r) => r.kind === "fill");
    const dividends = page.rows.filter((r) => r.kind === "dividend");
    expect(fills).toHaveLength(1);
    expect(dividends).toHaveLength(1);
    expect(fills[0]?.trade?.fee?.minor).toBe(150n);
    expect(JSON.stringify(logs)).not.toContain("IBKR_FLEX_TOKEN_777");

    // Non-report auth method without report-only proof -> rejected
    await expect(
      provider.connect(CTX, { method: "api", secret }),
    ).rejects.toThrow(ForbiddenError);

    // Run shared checkBroker gate including transport refusal checks
    const gateTransport = createBrokerTransport({
      provider: "ibkr",
      allowedHosts: IBKR_ALLOWED_HOSTS,
      allowedPathPrefixes: IBKR_ALLOWED_PATH_PREFIXES,
      fetchImpl: makeFetch(),
    });
    await checkBroker(
      ibkrProvider(gateTransport, { selectedAccounts: ["A"], pollDelayMs: 0 }),
      FIXTURE_PATH,
      {
        createWithTransport: (t) =>
          ibkrProvider(t, { selectedAccounts: ["A"], pollDelayMs: 0 }),
        allowedHosts: IBKR_ALLOWED_HOSTS,
        allowedPathPrefixes: IBKR_ALLOWED_PATH_PREFIXES,
      },
    );

    // Without live controlled trial, public registry remains strictly file-only
    expect(brokerProviders.has("ibkr")).toBe(false);
    expect(BROKER_REGISTRY_ENTRIES.ibkr?.status).toBe("file-only");
  });
});
