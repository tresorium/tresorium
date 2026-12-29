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
  TRADING212_ALLOWED_HOSTS,
  TRADING212_ALLOWED_PATH_PREFIXES,
  trading212Provider,
} from "../../packages/providers/src/index.js";
import { checkBroker } from "./brokerGate.js";

const FIXTURE_PATH = path.resolve(
  process.cwd(),
  "tests/fixtures/m3v2/trading212.json",
);

const CTX: Ctx = {
  workspace_id: "00000000-0000-4000-8000-000000000001",
  user_id: "00000000-0000-4000-8000-000000000002",
  role: "owner",
};

describe("M3v2-44 · Trading 212 connector", () => {
  it("deduplicates 2+2 pages with 1 shared fill to uniqueFills=3, excludes CFD, rejects off-origin pagination, fails closed without permission proof, passes checkBroker, and stays file-only", async () => {
    const fixture = JSON.parse(await fs.readFile(FIXTURE_PATH, "utf8")) as {
      accountInfo: Record<string, unknown>;
      pages: { page1: Record<string, unknown>; page2: Record<string, unknown> };
    };

    const makeFetch =
      (overrideInfo?: Record<string, unknown>, badNextUrl?: string): typeof fetch =>
      async (input) => {
        const url = String(input);
        if (url.includes("/equity/account/info")) {
          return new Response(
            JSON.stringify(overrideInfo ?? fixture.accountInfo),
            { status: 200 },
          );
        }
        if (url.includes("cursor=p2")) {
          return new Response(JSON.stringify(fixture.pages.page2), {
            status: 200,
          });
        }
        if (url.includes("/equity/history/orders")) {
          const p1 = badNextUrl
            ? { ...fixture.pages.page1, nextPagePath: badNextUrl }
            : fixture.pages.page1;
          return new Response(JSON.stringify(p1), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

    const transport = createBrokerTransport({
      provider: "trading212",
      allowedHosts: TRADING212_ALLOWED_HOSTS,
      allowedPathPrefixes: TRADING212_ALLOWED_PATH_PREFIXES,
      fetchImpl: makeFetch(),
    });
    const provider = trading212Provider(transport);

    const secret = new TextEncoder().encode("T212_KEY:T212_SECRET");
    const ref = await provider.connect(CTX, { method: "api", secret });
    const proof = await provider.verifyPermissions(CTX, ref);
    assertReadOnly(proof, {
      expectedRef: ref,
      requiredAccounts: ["T212-INVEST", "T212-ISA"],
    });

    // CFD account MUST be excluded from listed accounts
    const accounts = await provider.listAccounts(CTX, ref);
    expect(accounts.map((a) => a.remoteRef)).toEqual([
      "T212-INVEST",
      "T212-ISA",
    ]);

    // 2 pages with 2+2 fills sharing 1 fill -> uniqueFills = 3
    const p1 = await provider.pullEvents(
      CTX,
      ref,
      "T212-INVEST",
      { from: "2026-01-01", to: "2026-12-31" },
      null,
    );
    expect(p1.next).toBeTruthy();
    const p2 = await provider.pullEvents(
      CTX,
      ref,
      "T212-INVEST",
      { from: "2026-01-01", to: "2026-12-31" },
      p1.next,
    );
    expect(p2.next).toBeNull();
    const uniqueFills = new Set(
      [...p1.rows, ...p2.rows]
        .filter((r) => r.kind === "fill")
        .map((r) => r.externalId),
    ).size;
    expect(uniqueFills).toBe(3);

    // Off-origin nextPagePath MUST be rejected
    const badOriginTransport = createBrokerTransport({
      provider: "trading212",
      allowedHosts: TRADING212_ALLOWED_HOSTS,
      allowedPathPrefixes: TRADING212_ALLOWED_PATH_PREFIXES,
      fetchImpl: makeFetch(undefined, "https://evil.attacker.example/api/v0/equity/history/orders?cursor=x"),
    });
    const badOriginProvider = trading212Provider(badOriginTransport);
    const badOriginRef = await badOriginProvider.connect(CTX, { method: "api", secret });
    await expect(
      badOriginProvider.pullEvents(
        CTX,
        badOriginRef,
        "T212-INVEST",
        { from: "2026-01-01", to: "2026-12-31" },
        null,
      ),
    ).rejects.toThrow(ForbiddenError);

    // Unproven permissions (no permissions array returned) -> verified=false -> assertReadOnly rejects (file-only)
    const unprovenTransport = createBrokerTransport({
      provider: "trading212",
      allowedHosts: TRADING212_ALLOWED_HOSTS,
      allowedPathPrefixes: TRADING212_ALLOWED_PATH_PREFIXES,
      fetchImpl: makeFetch({ id: "T212-INVEST", currencyCode: "EUR" }),
    });
    const unprovenProvider = trading212Provider(unprovenTransport);
    const unprovenRef = await unprovenProvider.connect(CTX, { method: "api", secret });
    const unprovenProof = await unprovenProvider.verifyPermissions(CTX, unprovenRef);
    expect(unprovenProof.verified).toBe(false);
    expect(() => assertReadOnly(unprovenProof)).toThrow(ForbiddenError);

    // Shared checkBroker gate
    await checkBroker(provider, FIXTURE_PATH, {
      createWithTransport: (t) => trading212Provider(t),
      allowedHosts: TRADING212_ALLOWED_HOSTS,
      allowedPathPrefixes: TRADING212_ALLOWED_PATH_PREFIXES,
    });

    expect(brokerProviders.has("trading212")).toBe(false);
    expect(BROKER_REGISTRY_ENTRIES.trading212?.status).toBe("file-only");
  });
});
