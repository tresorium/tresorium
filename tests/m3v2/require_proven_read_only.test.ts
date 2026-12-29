import { describe, expect, it } from "vitest";
import {
  assertReadOnly,
  ForbiddenError,
  type PermissionProof,
} from "../../packages/core/src/index.js";
import {
  createBrokerTransport,
  type BrokerTransportLogEntry,
} from "../../packages/providers/src/index.js";

function validProof(overrides: Partial<PermissionProof> = {}): PermissionProof {
  return {
    ref: { id: "conn-1", provider: "ibkr" },
    verified: true,
    grants: ["read"],
    accounts: ["U123456"],
    checkedAt: "2026-12-21T12:00:00.000Z",
    evidence: "verified-token-scope-read",
    ...overrides,
  };
}

describe("M3v2-39 · Neutral BrokerSyncProvider & assertReadOnly policy", () => {
  it("accepts a proven read-only PermissionProof covering selected accounts", () => {
    expect(() =>
      assertReadOnly(validProof(), {
        expectedRef: { id: "conn-1", provider: "ibkr" },
        requiredAccounts: ["U123456"],
      }),
    ).not.toThrow();
  });

  it("rejects verified:false, trade, withdraw, transfer, manage, unknown grant, or balance-only proof with UNVERIFIED_PERMISSIONS", () => {
    const rejectedCases: Array<{ label: string; proof: PermissionProof }> = [
      { label: "verified:false", proof: validProof({ verified: false }) },
      { label: "trade grant", proof: validProof({ grants: ["read", "trade"] }) },
      { label: "withdraw grant", proof: validProof({ grants: ["read", "withdraw"] }) },
      { label: "transfer grant", proof: validProof({ grants: ["read", "transfer"] }) },
      { label: "manage grant", proof: validProof({ grants: ["read", "manage"] }) },
      { label: "unknown grant", proof: validProof({ grants: ["read", "exotic_perm"] }) },
      { label: "balance-only", proof: validProof({ grants: ["balance_only"] }) },
      { label: "empty grants", proof: validProof({ grants: [] }) },
      { label: "missing evidence", proof: validProof({ evidence: "" }) },
    ];

    for (const tc of rejectedCases) {
      let activated = true;
      try {
        assertReadOnly(tc.proof);
      } catch (err) {
        activated = false;
        expect(err, tc.label).toBeInstanceOf(ForbiddenError);
        expect((err as ForbiddenError).code, tc.label).toBe(
          "UNVERIFIED_PERMISSIONS",
        );
      }
      expect(activated, tc.label).toBe(false);
    }
  });

  it("rejects proof when connection ref mismatches or selected account is uncovered", () => {
    expect(() =>
      assertReadOnly(validProof(), {
        expectedRef: { id: "conn-OTHER", provider: "ibkr" },
      }),
    ).toThrow(ForbiddenError);

    expect(() =>
      assertReadOnly(validProof({ accounts: ["A"] }), {
        requiredAccounts: ["A", "B"],
      }),
    ).toThrow(ForbiddenError);
  });

  it("rejects unofficial hosts, localhost/private IPs, redirects, and oversized responses while logging zero URL/query/headers/secrets", async () => {
    const logs: BrokerTransportLogEntry[] = [];
    const secret = "SUPER_SECRET_API_TOKEN_999";

    const transport = createBrokerTransport({
      provider: "test-broker",
      allowedHosts: ["api.official-broker.test"],
      allowedPathPrefixes: ["/v1/"],
      maxBytes: 64,
      timeoutMs: 5_000,
      onLog: (entry) => logs.push(entry),
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/v1/redirect")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/steal" },
          });
        }
        if (url.includes("/v1/huge")) {
          return new Response("x".repeat(200), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    // Unofficial host -> rejected
    await expect(
      transport({
        host: "evil.example.com",
        path: "/v1/accounts",
        method: "GET",
        headers: { authorization: `Bearer ${secret}` },
      }),
    ).rejects.toThrow(ForbiddenError);

    // Localhost / private IP -> rejected
    await expect(
      transport({
        host: "127.0.0.1",
        path: "/v1/accounts",
        method: "GET",
        headers: {},
      }),
    ).rejects.toThrow(ForbiddenError);

    // Disallowed path prefix -> rejected
    await expect(
      transport({
        host: "api.official-broker.test",
        path: "/admin/orders",
        method: "GET",
        headers: {},
      }),
    ).rejects.toThrow(ForbiddenError);

    // Redirect (302) -> rejected
    await expect(
      transport({
        host: "api.official-broker.test",
        path: `/v1/redirect?token=${secret}`,
        method: "GET",
        headers: { authorization: `Bearer ${secret}` },
      }),
    ).rejects.toThrow(ForbiddenError);

    // Oversized response (> maxBytes) -> rejected
    await expect(
      transport({
        host: "api.official-broker.test",
        path: "/v1/huge",
        method: "GET",
        headers: {},
      }),
    ).rejects.toThrow();

    // Valid request succeeds
    const bytes = await transport({
      host: "api.official-broker.test",
      path: `/v1/accounts?token=${secret}`,
      method: "GET",
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(new TextDecoder().decode(bytes)).toBe('{"ok":true}');

    // Verify ZERO URL, query, headers, or secrets appear anywhere in logs
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(secret);
    expect(serializedLogs).not.toContain("token=");
    expect(serializedLogs).not.toContain("https://");
    expect(serializedLogs).not.toContain("authorization");
    expect(logs.length).toBeGreaterThan(0);
    for (const entry of logs) {
      expect(Object.keys(entry).sort()).toEqual([
        "durationMs",
        "operation",
        "provider",
        "status",
      ]);
    }

    // C5: Host resolving to private IP via DNS is blocked
    const dnsBlockedTransport = createBrokerTransport({
      provider: "test-broker",
      allowedHosts: ["api.official-broker.test"],
      allowedPathPrefixes: ["/v1/"],
      lookupHost: async () => ["169.254.169.254"],
      fetchImpl: async () => new Response("should-not-run", { status: 200 }),
    });
    await expect(
      dnsBlockedTransport({
        method: "GET",
        host: "api.official-broker.test",
        path: "/v1/accounts",
        headers: {},
      }),
    ).rejects.toThrow(ForbiddenError);

    // C5: Encoded path traversal blocked
    await expect(
      transport({
        method: "GET",
        host: "api.official-broker.test",
        path: "/v1/%2e%2e/admin",
        headers: {},
      }),
    ).rejects.toThrow(ForbiddenError);

    // C5: Streaming response exceeding maxBytes without Content-Length is aborted
    const streamTransport = createBrokerTransport({
      provider: "test-broker",
      allowedHosts: ["api.official-broker.test"],
      allowedPathPrefixes: ["/v1/"],
      maxBytes: 16,
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(10));
              controller.enqueue(new Uint8Array(10));
              controller.close();
            },
          }),
          { status: 200 },
        ),
    });
    await expect(
      streamTransport({
        method: "GET",
        host: "api.official-broker.test",
        path: "/v1/accounts",
        headers: {},
      }),
    ).rejects.toThrow(/maximum allowed size/);

    // M1: Arbitrary operation string is sanitized to method in logs
    const opLogs: BrokerTransportLogEntry[] = [];
    const opTransport = createBrokerTransport({
      provider: "test-broker",
      allowedHosts: ["api.official-broker.test"],
      allowedPathPrefixes: ["/v1/"],
      onLog: (e) => opLogs.push(e),
      fetchImpl: async () => new Response("ok", { status: 200 }),
    });
    await opTransport({
      method: "GET",
      host: "api.official-broker.test",
      path: "/v1/accounts",
      headers: {},
      operation: "LEAKED_SECRET_OP_999",
    });
    expect(JSON.stringify(opLogs)).not.toContain("LEAKED_SECRET_OP_999");
    expect(opLogs[0]?.operation).toBe("GET");
  });
});
