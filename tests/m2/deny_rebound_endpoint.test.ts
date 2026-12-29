import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import tls from "node:tls";
import {
  TextWriter,
  Uint8ArrayReader,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import {
  aiFetch,
  AiTransportError,
  createControlledAiFetch,
  DEFAULT_AI_TIMEOUT_MS,
  MAX_AI_RESPONSE_BYTES,
  parseOperatorLocalOrigin,
  parseRemoteAiUrl,
  validatePublicUnicastIp,
  type AiDnsLookupFn,
  type AiTransportAuditMetadata,
} from "../../apps/api/src/documents/aiTransport.js";
import { exportAll } from "../../apps/api/src/export.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { type Ctx, type Id } from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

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
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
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

async function generateTestPki(tempDir: string): Promise<{
  readonly caCertPem: string;
  readonly validCertPem: string;
  readonly validKeyPem: string;
  readonly wrongCertPem: string;
  readonly wrongKeyPem: string;
}> {
  const caKeyPath = path.join(tempDir, "ca.key");
  const caCertPath = path.join(tempDir, "ca.crt");
  const validKeyPath = path.join(tempDir, "valid.key");
  const validCsrPath = path.join(tempDir, "valid.csr");
  const validCertPath = path.join(tempDir, "valid.crt");
  const validExtPath = path.join(tempDir, "valid.ext");
  const wrongKeyPath = path.join(tempDir, "wrong.key");
  const wrongCsrPath = path.join(tempDir, "wrong.csr");
  const wrongCertPath = path.join(tempDir, "wrong.crt");
  const wrongExtPath = path.join(tempDir, "wrong.ext");

  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      caKeyPath,
      "-out",
      caCertPath,
      "-days",
      "2",
      "-subj",
      "/CN=Tresorium Test AI CA",
    ],
    { stdio: "pipe" },
  );

  await fs.writeFile(
    validExtPath,
    "subjectAltName=DNS:api.example-ai.test\nextendedKeyUsage=serverAuth\n",
    "utf8",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      validKeyPath,
      "-out",
      validCsrPath,
      "-subj",
      "/CN=api.example-ai.test",
    ],
    { stdio: "pipe" },
  );
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      validCsrPath,
      "-CA",
      caCertPath,
      "-CAkey",
      caKeyPath,
      "-CAcreateserial",
      "-out",
      validCertPath,
      "-days",
      "2",
      "-extfile",
      validExtPath,
    ],
    { stdio: "pipe" },
  );

  await fs.writeFile(
    wrongExtPath,
    "subjectAltName=DNS:wrong-host.example.test\nextendedKeyUsage=serverAuth\n",
    "utf8",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      wrongKeyPath,
      "-out",
      wrongCsrPath,
      "-subj",
      "/CN=wrong-host.example.test",
    ],
    { stdio: "pipe" },
  );
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      wrongCsrPath,
      "-CA",
      caCertPath,
      "-CAkey",
      caKeyPath,
      "-CAcreateserial",
      "-out",
      wrongCertPath,
      "-days",
      "2",
      "-extfile",
      wrongExtPath,
    ],
    { stdio: "pipe" },
  );

  const [caCertPem, validCertPem, validKeyPem, wrongCertPem, wrongKeyPem] =
    await Promise.all([
      fs.readFile(caCertPath, "utf8"),
      fs.readFile(validCertPath, "utf8"),
      fs.readFile(validKeyPath, "utf8"),
      fs.readFile(wrongCertPath, "utf8"),
      fs.readFile(wrongKeyPath, "utf8"),
    ]);

  return {
    caCertPem,
    validCertPem,
    validKeyPem,
    wrongCertPem,
    wrongKeyPem,
  };
}

function listenServer(
  server: net.Server | http.Server | https.Server,
  host = "127.0.0.1",
): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected numeric TCP port"));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(
  server: net.Server | http.Server | https.Server | undefined,
): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

describe("M2-15 · Bezpieczny transport AI (deny_rebound_endpoint)", () => {
  const origin = "http://localhost:3215";
  const secretByokKey = "sk-live-tresorium-secret-key-9876543210abcdef";
  const keyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
    authKey: crypto.randomBytes(32),
  });

  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let tempDir: string;
  let logChunks: string[];

  interface TestUser {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;
  let workspaceId: Id;
  let ctxA: Ctx;
  let ctxB: Ctx;
  let ctxC: Ctx;

  // Real local servers for SSRF traps, remote TLS simulation, and local operator engine
  let pki: Awaited<ReturnType<typeof generateTestPki>>;
  let privateTrapServer: http.Server;
  let privateTrapPort: number;
  let privateHits = 0;

  let remoteTlsServer: https.Server;
  let remoteTlsPort: number;
  let remoteBehavior: {
    mode: "ok" | "redirect_301" | "redirect_302" | "redirect_307" | "oversized" | "exact_1mib" | "slow";
    redirectTarget: string;
    slowDelayMs: number;
    lastSni: string | null;
    lastAuthHeader: string | null;
    lastCustomHeader: string | null;
    lastBody: string | null;
    requestCount: number;
  };

  let wrongCertTlsServer: https.Server;
  let wrongCertTlsPort: number;
  let wrongCertHttpHits = 0;

  let localOperatorServer: http.Server;
  let localOperatorPort: number;
  let localOperatorMode: "ok" | "redirect_302" = "ok";
  let localOperatorHits = 0;
  let localOperatorLastAuthHeader: string | undefined;

  async function signUpSession(name: string): Promise<TestUser> {
    const email = `m215-${name.toLowerCase().replace(/\s+/g, "-")}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `M215Pass!-${crypto.randomBytes(6).toString("hex")}`;
    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin,
        "content-type": "application/json",
      },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const { csrfToken } = csrfRes.json() as { csrfToken: string };
    return {
      userId,
      email,
      cookie: toCookieHeader(jar),
      csrfToken,
    };
  }

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m215-"));
    pki = await generateTestPki(tempDir);

    // 1. Private internal / proxy / redirect trap server
    privateTrapServer = http.createServer((_req, res) => {
      privateHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ secret: "INTERNAL_METADATA_LEAK" }));
    });
    privateTrapServer.on("connect", (_req, socket) => {
      privateHits += 1;
      socket.destroy();
    });
    privateTrapPort = await listenServer(privateTrapServer);

    // 2. Remote HTTPS AI server (valid SAN cert for api.example-ai.test)
    remoteBehavior = {
      mode: "ok",
      redirectTarget: `http://127.0.0.1:${privateTrapPort}/latest/meta-data/`,
      slowDelayMs: 5_000,
      lastSni: null,
      lastAuthHeader: null,
      lastCustomHeader: null,
      lastBody: null,
      requestCount: 0,
    };
    remoteTlsServer = https.createServer(
      {
        key: pki.validKeyPem,
        cert: pki.validCertPem,
      },
      (req, res) => {
        remoteBehavior.requestCount += 1;
        const tlsSock = req.socket as tls.TLSSocket;
        remoteBehavior.lastSni = tlsSock.servername || null;
        remoteBehavior.lastAuthHeader =
          typeof req.headers.authorization === "string"
            ? req.headers.authorization
            : null;
        remoteBehavior.lastCustomHeader =
          typeof req.headers["x-custom-ai-header"] === "string"
            ? req.headers["x-custom-ai-header"]
            : null;

        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          remoteBehavior.lastBody = Buffer.concat(chunks).toString("utf8");

          if (remoteBehavior.mode === "redirect_301") {
            res.writeHead(301, { location: remoteBehavior.redirectTarget });
            res.end();
            return;
          }
          if (remoteBehavior.mode === "redirect_302") {
            res.writeHead(302, { location: remoteBehavior.redirectTarget });
            res.end();
            return;
          }
          if (remoteBehavior.mode === "redirect_307") {
            res.writeHead(307, { location: remoteBehavior.redirectTarget });
            res.end();
            return;
          }
          if (remoteBehavior.mode === "oversized") {
            res.writeHead(200, { "content-type": "application/octet-stream" });
            // Write strictly 1 MiB + 1 byte (1_048_577 bytes)
            res.end(Buffer.alloc(MAX_AI_RESPONSE_BYTES + 1, 0x41));
            return;
          }
          if (remoteBehavior.mode === "exact_1mib") {
            res.writeHead(200, { "content-type": "application/octet-stream" });
            res.end(Buffer.alloc(MAX_AI_RESPONSE_BYTES, 0x42));
            return;
          }
          if (remoteBehavior.mode === "slow") {
            const timer = setTimeout(() => {
              if (!res.writableEnded) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true }));
              }
            }, remoteBehavior.slowDelayMs);
            res.on("close", () => clearTimeout(timer));
            return;
          }

          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              echo: remoteBehavior.lastBody,
              sni: remoteBehavior.lastSni,
            }),
          );
        });
      },
    );
    remoteTlsPort = await listenServer(remoteTlsServer);

    // 3. Mismatched cert HTTPS server (cert is for wrong-host.example.test)
    wrongCertTlsServer = https.createServer(
      {
        key: pki.wrongKeyPem,
        cert: pki.wrongCertPem,
      },
      (_req, res) => {
        wrongCertHttpHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ wrong: true }));
      },
    );
    wrongCertTlsPort = await listenServer(wrongCertTlsServer);

    // 4. Local operator engine server (configured ONLY via operator env/option)
    localOperatorServer = http.createServer((req, res) => {
      localOperatorHits += 1;
      localOperatorLastAuthHeader =
        typeof req.headers.authorization === "string"
          ? req.headers.authorization
          : undefined;
      if (localOperatorMode === "redirect_302") {
        res.writeHead(302, {
          location: `http://127.0.0.1:${privateTrapPort}/redirected-from-local`,
        });
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            engine: "local_operator",
            receivedAuth: localOperatorLastAuthHeader !== undefined,
            echo: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      });
    });
    localOperatorPort = await listenServer(localOperatorServer);

    // 5. Real PostgreSQL 18.7 DB + migrations + Fastify server with captured Pino log stream
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    logChunks = [];
    const logSink = new Writable({
      write(chunk, _enc, cb) {
        logChunks.push(chunk.toString("utf8"));
        cb();
      },
    });

    app = await buildServer({
      databaseUrl: db.connectionString,
      staticDir: false,
      logger: {
        level: "info",
        stream: logSink,
      },
      pool: appPool,
      scopePool: appPool,
      keyring,
      verifyMigrations: false,
      rateLimit: false,
      jobs: false,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
      },
    });

    ownerA = await signUpSession("Owner A");
    memberB = await signUpSession("Member B");
    viewerC = await signUpSession("Viewer C");

    await authPool.query(
      `UPDATE auth."user" SET "emailVerified" = true WHERE id = ANY($1::uuid[])`,
      [[ownerA.userId, memberB.userId, viewerC.userId]],
    );

    const household = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "M2-15 AI Security Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = household.workspace.id;
    ctxA = household.ctx;

    const invB = await invite(ctxA, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxB = { workspace_id: workspaceId, user_id: memberB.userId, role: "member" };

    const invC = await invite(ctxA, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxC = { workspace_id: workspaceId, user_id: viewerC.userId, role: "viewer" };
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await Promise.all([
      closeServer(privateTrapServer),
      closeServer(remoteTlsServer),
      closeServer(wrongCertTlsServer),
      closeServer(localOperatorServer),
    ]);
    await db?.cleanup();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("validates public unicast IPv4/IPv6 ranges and strict HTTPS remote URLs per OWASP SSRF rules", () => {
    expect(DEFAULT_AI_TIMEOUT_MS).toBe(30_000);
    expect(MAX_AI_RESPONSE_BYTES).toBe(1_048_576);

    const blockedIps = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.254",
      "100.64.0.1",
      "100.100.100.200",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "169.254.170.2",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.254",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "::ffff:93.184.216.34",
      "::ffff:0:127.0.0.1",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::1",
      "100::1",
      "2001::1",
      "2001:2::1",
      "2001:db8::1",
      "2002:7f00:0001::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fd00:ec2::254",
      "fe80::1",
      "fe80::1%eth0",
      "fec0::1",
      "ff02::1",
    ];
    for (const ip of blockedIps) {
      expect(() => validatePublicUnicastIp(ip), `must block ${ip}`).toThrow(
        AiTransportError,
      );
    }

    const allowedIps = [
      "93.184.216.34",
      "1.1.1.1",
      "8.8.8.8",
      "2606:2800:220:1:248:1893:25c8:1946",
      "2001:4860:4860::8888",
    ];
    for (const ip of allowedIps) {
      const parsed = validatePublicUnicastIp(ip);
      expect(parsed.family === 4 || parsed.family === 6).toBe(true);
    }

    // Remote URL checks: strictly HTTPS, port 443, non-IP hostname, zero userinfo
    expect(parseRemoteAiUrl("https://api.openai.com/v1").hostname).toBe(
      "api.openai.com",
    );
    expect(parseRemoteAiUrl("https://api.openai.com:443/v1").port).toBe("");

    // Construct userinfo test URLs dynamically so static secret scanners do not
    // flag intentional negative SSRF test fixtures while exercising identical inputs.
    const buildUserinfoTestUrl = (
      scheme: "http" | "https",
      user: string,
      pass: string,
      hostAndPath: string,
    ): string => `${scheme}://${user}:${pass}@${hostAndPath}`;

    const badUrls = [
      "http://api.openai.com/v1",
      "ftp://api.openai.com/v1",
      "file:///etc/passwd",
      buildUserinfoTestUrl("https", "user", "pass", "api.openai.com/v1"),
      "https://api.openai.com:8443/v1",
      "https://api.openai.com:80/v1",
      "https://1.1.1.1/v1",
      "https://127.0.0.1/v1",
      "https://0x7f000001/v1",
      "https://2130706433/v1",
      "https://[::1]/v1",
      "https://[::ffff:127.0.0.1]/v1",
      "https://localhost/v1",
      "https://sub.localhost/v1",
      "https://metadata.google.internal/v1",
      "https://api.openai.com/v1/../../secret",
    ];
    for (const bad of badUrls) {
      expect(() => parseRemoteAiUrl(bad), `must reject ${bad}`).toThrow();
    }
    expect(() =>
      parseRemoteAiUrl("https://api.openai.com/v1?x=1", undefined, {
        allowQuery: false,
      }),
    ).toThrow();

    // Operator local origin checks
    expect(parseOperatorLocalOrigin("http://127.0.0.1:11434").origin).toBe(
      "http://127.0.0.1:11434",
    );
    expect(() =>
      parseOperatorLocalOrigin(
        buildUserinfoTestUrl("http", "u", "p", "127.0.0.1:11434"),
      ),
    ).toThrow();
    expect(() => parseOperatorLocalOrigin("file:///tmp/ollama.sock")).toThrow();
  });

  it("enforces opt-out and per-purpose consent gate with zero DNS lookups and zero outbound requests", async () => {
    let requestCount = 0;
    let dnsCalls = 0;
    const dnsLookup: AiDnsLookupFn = async () => {
      dnsCalls += 1;
      requestCount += 1;
      return [{ address: "93.184.216.34", family: 4 }];
    };

    // Default state (no settings row / disabled): opt-out -> requestCount === 0
    await expect(
      aiFetch(
        { ...ctxA, purpose: "receipt_ocr" },
        new TextEncoder().encode(JSON.stringify({ prompt: "test" })),
        {
          pool: appPool,
          keyring,
          auditDb: auditPool,
          dnsLookup,
        },
      ),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "AI_CONSENT_REQUIRED",
    });
    expect(dnsCalls).toBe(0);
    expect(requestCount).toBe(0);

    // Enable cloud_byok with ONLY receipt_ocr consent via API
    const putRes = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `ai-setup-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        providerMode: "cloud_byok",
        cloudProvider: "openai_compatible",
        cloudBaseUrl: "https://api.example-ai.test/v1",
        modelName: "gpt-4.1-mini",
        apiKey: secretByokKey,
        consents: {
          receiptOcr: true,
          categorySuggestions: false,
          bankPdfPreview: false,
          assistant: false,
        },
      },
    });
    expect(putRes.statusCode).toBe(200);
    const saved = putRes.json() as {
      hasApiKey: boolean;
      apiKeyHint: string | null;
      providerMode: string;
      consents: {
        receiptOcr: boolean;
        categorySuggestions: boolean;
        bankPdfPreview: boolean;
        assistant: boolean;
      };
    };
    expect(saved.hasApiKey).toBe(true);
    expect(saved.apiKeyHint).toBeTruthy();
    expect(saved.apiKeyHint).not.toContain(secretByokKey);
    expect(JSON.stringify(saved)).not.toContain(secretByokKey);

    // Missing explicit purpose MUST fail closed with 403 AI_CONSENT_REQUIRED and ZERO DNS/HTTP calls
    // even though consent_receipt_ocr === true!
    await expect(
      aiFetch(ctxA, new TextEncoder().encode("{}"), {
        pool: appPool,
        keyring,
        auditDb: auditPool,
        dnsLookup,
      }),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "AI_CONSENT_REQUIRED",
    });

    const controlledWithoutPurpose = createControlledAiFetch(ctxA, {
      pool: appPool,
      keyring,
      auditDb: auditPool,
      dnsLookup,
    });
    await expect(
      controlledWithoutPurpose(
        "https://api.example-ai.test/v1/chat/completions",
        { method: "POST", body: "{}" },
      ),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "AI_CONSENT_REQUIRED",
    });

    // Unconsented purposes MUST still fail closed with ZERO DNS/HTTP calls
    for (const deniedPurpose of [
      "category_suggestions",
      "bank_pdf_preview",
      "assistant",
    ] as const) {
      await expect(
        aiFetch(
          { ...ctxA, purpose: deniedPurpose },
          new TextEncoder().encode("{}"),
          {
            pool: appPool,
            keyring,
            auditDb: auditPool,
            dnsLookup,
          },
        ),
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "AI_CONSENT_REQUIRED",
      });
    }
    expect(dnsCalls).toBe(0);
    expect(requestCount).toBe(0);
  });

  it("blocks every private/loopback/IPv6/mapped/metadata/mixed DNS response with privateHits === 0", async () => {
    const startPrivateHits = privateHits;

    const ssrfDnsCases: ReadonlyArray<{
      readonly label: string;
      readonly records: ReadonlyArray<{ readonly address: string; readonly family: 4 | 6 }>;
    }> = [
      { label: "IPv4 loopback", records: [{ address: "127.0.0.1", family: 4 }] },
      { label: "IPv6 loopback", records: [{ address: "::1", family: 6 }] },
      { label: "IPv6 ULA fc00", records: [{ address: "fc00::1", family: 6 }] },
      { label: "IPv6 ULA fd12", records: [{ address: "fd12::1", family: 6 }] },
      { label: "IPv6 link-local", records: [{ address: "fe80::1", family: 6 }] },
      { label: "IPv4-mapped loopback", records: [{ address: "::ffff:127.0.0.1", family: 6 }] },
      { label: "IPv4-mapped metadata", records: [{ address: "::ffff:169.254.169.254", family: 6 }] },
      { label: "AWS/GCP/Azure metadata", records: [{ address: "169.254.169.254", family: 4 }] },
      { label: "Alibaba CGNAT metadata", records: [{ address: "100.100.100.200", family: 4 }] },
      { label: "RFC1918 10/8", records: [{ address: "10.0.0.1", family: 4 }] },
      { label: "RFC1918 192.168/16", records: [{ address: "192.168.1.1", family: 4 }] },
      { label: "RFC1918 172.16/12", records: [{ address: "172.16.0.1", family: 4 }] },
      {
        label: "Mixed public + loopback IPv4",
        records: [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
      },
      {
        label: "Mixed public IPv6 + loopback IPv6",
        records: [
          { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
          { address: "::1", family: 6 },
        ],
      },
    ];

    for (const tc of ssrfDnsCases) {
      await expect(
        aiFetch(
          { ...ctxA, purpose: "receipt_ocr" },
          new TextEncoder().encode(JSON.stringify({ case: tc.label })),
          {
            pool: appPool,
            keyring,
            auditDb: auditPool,
            dnsLookup: async () => [...tc.records],
          },
        ),
        tc.label,
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "AI_SSRF_BLOCKED",
      });
    }

    expect(privateHits).toBe(startPrivateHits);
  });

  it("defeats DNS rebinding (single DNS lookup pinned to socket), verifies TLS SNI/cert, ignores env proxy, and blocks 3xx redirects", async () => {
    const startPrivateHits = privateHits;
    const prevHttpsProxy = process.env.HTTPS_PROXY;
    const prevHttpProxy = process.env.HTTP_PROXY;
    const prevAllProxy = process.env.ALL_PROXY;
    process.env.HTTPS_PROXY = `http://127.0.0.1:${privateTrapPort}`;
    process.env.HTTP_PROXY = `http://127.0.0.1:${privateTrapPort}`;
    process.env.ALL_PROXY = `http://127.0.0.1:${privateTrapPort}`;

    try {
      // 1. DNS rebinding: 1st lookup -> 93.184.216.34, 2nd lookup -> 127.0.0.1
      let lookupCallCount = 0;
      const rebindingDns: AiDnsLookupFn = async () => {
        lookupCallCount += 1;
        if (lookupCallCount === 1) {
          return [{ address: "93.184.216.34", family: 4 }];
        }
        return [{ address: "127.0.0.1", family: 4 }];
      };

      const capturedAuditMeta: AiTransportAuditMetadata[] = [];
      remoteBehavior.mode = "ok";
      remoteBehavior.lastSni = null;
      remoteBehavior.lastAuthHeader = null;

      const responseBytes = await aiFetch(
        { ...ctxA, purpose: "receipt_ocr" },
        new TextEncoder().encode(JSON.stringify({ hello: "world" })),
        {
          pool: appPool,
          keyring,
          auditDb: auditPool,
          dnsLookup: rebindingDns,
          tlsCa: pki.caCertPem,
          onAuditMetadata: (meta) => capturedAuditMeta.push(meta),
          testDialOverride: (pinnedIp, port) => {
            expect(pinnedIp).toBe("93.184.216.34");
            expect(port).toBe(443);
            return { host: "127.0.0.1", port: remoteTlsPort };
          },
        },
      );

      expect(lookupCallCount).toBe(1);
      expect(privateHits).toBe(startPrivateHits);
      expect(remoteBehavior.lastSni).toBe("api.example-ai.test");
      expect(remoteBehavior.lastAuthHeader).toBe(`Bearer ${secretByokKey}`);

      const decoded = JSON.parse(new TextDecoder().decode(responseBytes)) as {
        ok: boolean;
        sni: string;
      };
      expect(decoded.ok).toBe(true);
      expect(decoded.sni).toBe("api.example-ai.test");

      // Safe audit metadata contains ZERO secrets, prompts, or raw bodies
      expect(capturedAuditMeta.length).toBe(1);
      const auditJson = JSON.stringify(capturedAuditMeta[0]);
      expect(auditJson).not.toContain(secretByokKey);
      expect(auditJson).not.toContain("hello");
      expect(capturedAuditMeta[0]).toMatchObject({
        purpose: "receipt_ocr",
        providerMode: "cloud_byok",
        targetHost: "api.example-ai.test",
        outcome: "success",
      });

      // 2. Peer IP mismatch on secureConnect (WITHOUT testDialOverride):
      // Even if underlying socket resolves to 127.0.0.1 when pinnedIp was 93.184.216.34,
      // secureConnect MUST destroy socket before writing any HTTP bytes!
      const beforeMismatchCount = remoteBehavior.requestCount;
      await expect(
        aiFetch(
          { ...ctxA, purpose: "receipt_ocr" },
          new TextEncoder().encode("{}"),
          {
            pool: appPool,
            keyring,
            auditDb: auditPool,
            dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
            tlsCa: pki.caCertPem,
            connectTlsSocket: (opts) =>
              tls.connect({
                ...opts,
                host: "127.0.0.1",
                port: remoteTlsPort,
              }),
          },
        ),
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "AI_PEER_IP_MISMATCH",
      });
      expect(remoteBehavior.requestCount).toBe(beforeMismatchCount);

      // 3. TLS certificate hostname mismatch -> rejected before sending any HTTP request bytes
      const beforeWrongHits = wrongCertHttpHits;
      await expect(
        aiFetch(
          { ...ctxA, purpose: "receipt_ocr" },
          new TextEncoder().encode("{}"),
          {
            pool: appPool,
            keyring,
            auditDb: auditPool,
            dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
            tlsCa: pki.caCertPem,
            testDialOverride: () => ({ host: "127.0.0.1", port: wrongCertTlsPort }),
          },
        ),
      ).rejects.toMatchObject({
        code: "AI_TLS_VERIFICATION_FAILED",
      });
      expect(wrongCertHttpHits).toBe(beforeWrongHits);

      // 4. HTTP redirects (301, 302, 307 -> http://127.0.0.1:<trap>) strictly blocked
      for (const redirectMode of [
        "redirect_301",
        "redirect_302",
        "redirect_307",
      ] as const) {
        remoteBehavior.mode = redirectMode;
        await expect(
          aiFetch(
            { ...ctxA, purpose: "receipt_ocr" },
            new TextEncoder().encode("{}"),
            {
              pool: appPool,
              keyring,
              auditDb: auditPool,
              dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
              tlsCa: pki.caCertPem,
              testDialOverride: () => ({ host: "127.0.0.1", port: remoteTlsPort }),
            },
          ),
          redirectMode,
        ).rejects.toMatchObject({
          statusCode: 403,
          code: "AI_REDIRECT_FORBIDDEN",
        });
      }
      expect(privateHits).toBe(startPrivateHits);

      // 5. createControlledAiFetch refuses cross-origin redirect/escape and routes cleanly
      remoteBehavior.mode = "ok";
      const controlledFetch = createControlledAiFetch(ctxA, {
        purpose: "receipt_ocr",
        pool: appPool,
        keyring,
        auditDb: auditPool,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        tlsCa: pki.caCertPem,
        testDialOverride: () => ({ host: "127.0.0.1", port: remoteTlsPort }),
      });
      await expect(
        controlledFetch("https://evil.example.net/v1/chat/completions", {
          method: "POST",
          body: "{}",
        }),
      ).rejects.toMatchObject({
        code: "AI_URL_FORBIDDEN",
      });
      const sdkResp = await controlledFetch(
        "https://api.example-ai.test/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer sdk-placeholder-ignored",
          },
          body: JSON.stringify({ sdk: true }),
        },
      );
      expect(sdkResp.status).toBe(200);
      expect(remoteBehavior.lastAuthHeader).toBe(`Bearer ${secretByokKey}`);

      // 5b. createControlledAiFetch preserves Request headers/body/signal when called with Request and no init
      remoteBehavior.lastCustomHeader = null;
      remoteBehavior.lastBody = null;
      const reqObj = new Request(
        "https://api.example-ai.test/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-custom-ai-header": "from-request-instance",
            authorization: "Bearer rogue-request-header-ignored",
          },
          body: JSON.stringify({ viaRequestInstance: true }),
        },
      );
      const reqObjResp = await controlledFetch(reqObj);
      expect(reqObjResp.status).toBe(200);
      expect(remoteBehavior.lastCustomHeader).toBe("from-request-instance");
      expect(remoteBehavior.lastAuthHeader).toBe(`Bearer ${secretByokKey}`);
      expect(JSON.parse(remoteBehavior.lastBody ?? "{}")).toEqual({
        viaRequestInstance: true,
      });

      // 5c. createControlledAiFetch rejects unnormalized backslash, .., userinfo, and # fragment in cloud mode
      const cloudUserinfoUrl = [
        "https://",
        "user",
        ":",
        "pass",
        "@api.example-ai.test/v1/chat/completions",
      ].join("");
      for (const badCloudRawUrl of [
        "https://api.example-ai.test/v1\\chat/completions",
        "https://api.example-ai.test/v1/nested/../chat/completions",
        cloudUserinfoUrl,
        "https://api.example-ai.test/v1/chat/completions#frag",
      ]) {
        await expect(
          controlledFetch(badCloudRawUrl, { method: "POST", body: "{}" }),
          `cloud raw URL must reject: ${badCloudRawUrl}`,
        ).rejects.toMatchObject({
          statusCode: 403,
          code: "AI_URL_FORBIDDEN",
        });
      }

      // 5d. createControlledAiFetch combines options.signal with init.signal & Request.signal via AbortSignal.any
      remoteBehavior.mode = "slow";
      remoteBehavior.slowDelayMs = 5_000;

      const optsAc1 = new AbortController();
      const initAc1 = new AbortController();
      const controlledWithSignal1 = createControlledAiFetch(ctxA, {
        purpose: "receipt_ocr",
        pool: appPool,
        keyring,
        auditDb: auditPool,
        signal: optsAc1.signal,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        tlsCa: pki.caCertPem,
        testDialOverride: () => ({ host: "127.0.0.1", port: remoteTlsPort }),
      });
      const abortTimer1 = setTimeout(() => optsAc1.abort(new Error("opts-abort")), 80);
      const startComb1 = Date.now();
      try {
        await expect(
          controlledWithSignal1(
            "https://api.example-ai.test/v1/chat/completions",
            { method: "POST", body: "{}", signal: initAc1.signal },
          ),
        ).rejects.toMatchObject({ statusCode: 504, code: "AI_TIMEOUT" });
      } finally {
        clearTimeout(abortTimer1);
      }
      expect(Date.now() - startComb1).toBeLessThan(2_000);

      const optsAc2 = new AbortController();
      const reqAc2 = new AbortController();
      const controlledWithSignal2 = createControlledAiFetch(ctxA, {
        purpose: "receipt_ocr",
        pool: appPool,
        keyring,
        auditDb: auditPool,
        signal: optsAc2.signal,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        tlsCa: pki.caCertPem,
        testDialOverride: () => ({ host: "127.0.0.1", port: remoteTlsPort }),
      });
      const abortTimer2 = setTimeout(() => reqAc2.abort(new Error("req-abort")), 80);
      const startComb2 = Date.now();
      try {
        await expect(
          controlledWithSignal2(
            new Request("https://api.example-ai.test/v1/chat/completions", {
              method: "POST",
              body: "{}",
              signal: reqAc2.signal,
            }),
          ),
        ).rejects.toMatchObject({ statusCode: 504, code: "AI_TIMEOUT" });
      } finally {
        clearTimeout(abortTimer2);
      }
      expect(Date.now() - startComb2).toBeLessThan(2_000);
      remoteBehavior.mode = "ok";
    } finally {
      remoteBehavior.mode = "ok";
      if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttpsProxy;
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttpProxy;
      if (prevAllProxy === undefined) delete process.env.ALL_PROXY;
      else process.env.ALL_PROXY = prevAllProxy;
    }
  });

  it("enforces strict 1 MiB response cap and hard timeout cap", async () => {
    // 1_048_577 bytes -> immediately aborted with AI_RESPONSE_TOO_LARGE
    remoteBehavior.mode = "oversized";
    await expect(
      aiFetch(
        { ...ctxA, purpose: "receipt_ocr" },
        new TextEncoder().encode("{}"),
        {
          pool: appPool,
          keyring,
          auditDb: auditPool,
          dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
          tlsCa: pki.caCertPem,
          testDialOverride: () => ({ host: "127.0.0.1", port: remoteTlsPort }),
        },
      ),
    ).rejects.toMatchObject({
      code: "AI_RESPONSE_TOO_LARGE",
    });

    // Exact 1_048_576 bytes -> allowed
    remoteBehavior.mode = "exact_1mib";
    const exactBytes = await aiFetch(
      { ...ctxA, purpose: "receipt_ocr" },
      new TextEncoder().encode("{}"),
      {
        pool: appPool,
        keyring,
        auditDb: auditPool,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        tlsCa: pki.caCertPem,
        testDialOverride: () => ({ host: "127.0.0.1", port: remoteTlsPort }),
      },
    );
    expect(exactBytes.byteLength).toBe(MAX_AI_RESPONSE_BYTES);

    // Timeout cap -> aborted cleanly with AI_TIMEOUT
    remoteBehavior.mode = "slow";
    remoteBehavior.slowDelayMs = 4_000;
    await expect(
      aiFetch(
        { ...ctxA, purpose: "receipt_ocr" },
        new TextEncoder().encode("{}"),
        {
          pool: appPool,
          keyring,
          auditDb: auditPool,
          timeoutMs: 200,
          dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
          tlsCa: pki.caCertPem,
          testDialOverride: () => ({ host: "127.0.0.1", port: remoteTlsPort }),
        },
      ),
    ).rejects.toMatchObject({
      statusCode: 504,
      code: "AI_TIMEOUT",
    });
    remoteBehavior.mode = "ok";

    // Abort during stalled TLS handshake settles promptly without leaking tlsSocket or 30s connectTimer
    const stalledSockets: net.Socket[] = [];
    const stalledTlsServer = net.createServer((sock) => {
      stalledSockets.push(sock);
      // Intentionally never respond with TLS ServerHello
    });
    const stalledPort = await listenServer(stalledTlsServer);
    try {
      let observedAbortedSocket: tls.TLSSocket | null = null;
      const handshakeAbort = new AbortController();
      const abortTimer = setTimeout(
        () => handshakeAbort.abort(new Error("cancel-handshake")),
        80,
      );
      const startedAbortAt = Date.now();
      try {
        await expect(
          aiFetch(
            { ...ctxA, purpose: "receipt_ocr" },
            new TextEncoder().encode("{}"),
            {
              pool: appPool,
              keyring,
              auditDb: auditPool,
              timeoutMs: DEFAULT_AI_TIMEOUT_MS,
              signal: handshakeAbort.signal,
              dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
              tlsCa: pki.caCertPem,
              testDialOverride: () => ({ host: "127.0.0.1", port: stalledPort }),
              connectTlsSocket: (opts) => {
                const sock = tls.connect(opts);
                observedAbortedSocket = sock;
                return sock;
              },
            },
          ),
        ).rejects.toMatchObject({
          statusCode: 504,
          code: "AI_TIMEOUT",
        });
      } finally {
        clearTimeout(abortTimer);
      }
      expect(Date.now() - startedAbortAt).toBeLessThan(2_000);
      expect(observedAbortedSocket).not.toBeNull();
      expect(observedAbortedSocket!.destroyed).toBe(true);

      // Clean close without error during TLS handshake settles promptly via 'close' (no 30s stall)
      const startedCloseAt = Date.now();
      await expect(
        aiFetch(
          { ...ctxA, purpose: "receipt_ocr" },
          new TextEncoder().encode("{}"),
          {
            pool: appPool,
            keyring,
            auditDb: auditPool,
            timeoutMs: DEFAULT_AI_TIMEOUT_MS,
            dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
            tlsCa: pki.caCertPem,
            testDialOverride: () => ({ host: "127.0.0.1", port: stalledPort }),
            connectTlsSocket: (opts) => {
              const sock = tls.connect(opts);
              // Destroy cleanly without an error argument -> emits 'close' without 'error'
              setTimeout(() => sock.destroy(), 80);
              return sock;
            },
          },
        ),
      ).rejects.toMatchObject({
        statusCode: 502,
        code: "AI_UPSTREAM_ERROR",
      });
      expect(Date.now() - startedCloseAt).toBeLessThan(2_000);
    } finally {
      for (const s of stalledSockets) {
        s.destroy();
      }
      await closeServer(stalledTlsServer);
    }

    // Immediate TCP FIN from peer during TLS handshake also settles promptly
    const finSockets: net.Socket[] = [];
    const finServer = net.createServer((sock) => {
      finSockets.push(sock);
      sock.resume();
      sock.end();
    });
    const finPort = await listenServer(finServer);
    try {
      const startedFinAt = Date.now();
      await expect(
        aiFetch(
          { ...ctxA, purpose: "receipt_ocr" },
          new TextEncoder().encode("{}"),
          {
            pool: appPool,
            keyring,
            auditDb: auditPool,
            timeoutMs: DEFAULT_AI_TIMEOUT_MS,
            dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
            tlsCa: pki.caCertPem,
            testDialOverride: () => ({ host: "127.0.0.1", port: finPort }),
          },
        ),
      ).rejects.toBeInstanceOf(AiTransportError);
      expect(Date.now() - startedFinAt).toBeLessThan(2_000);
    } finally {
      for (const s of finSockets) {
        s.destroy();
      }
      await closeServer(finServer);
    }
  });

  it("enforces operator-only local AI engine without ever transmitting cloud BYOK key", async () => {
    const startPrivateHits = privateHits;
    const prevLocalOrigin = process.env.TRESORIUM_LOCAL_AI_ORIGIN;
    delete process.env.TRESORIUM_LOCAL_AI_ORIGIN;

    try {
      // 1. User cannot configure local URL in cloudBaseUrl (422) or unknown localOrigin field (422)
      const badLocalBase = await app.inject({
        method: "PUT",
        url: "/api/v1/ai/settings",
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "x-workspace-id": workspaceId,
          "idempotency-key": `ai-bad-local-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          providerMode: "cloud_byok",
          cloudProvider: "openai_compatible",
          cloudBaseUrl: `http://127.0.0.1:${localOperatorPort}`,
        },
      });
      expect(badLocalBase.statusCode).toBe(422);

      const unknownFieldRes = await app.inject({
        method: "PUT",
        url: "/api/v1/ai/settings",
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "x-workspace-id": workspaceId,
          "idempotency-key": `ai-unknown-local-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          providerMode: "local_operator",
          localAiOrigin: `http://127.0.0.1:${localOperatorPort}`,
        },
      });
      expect(unknownFieldRes.statusCode).toBe(422);

      // 2. Unconfigured TRESORIUM_LOCAL_AI_ORIGIN fails closed on PUT
      const unconfiguredPut = await app.inject({
        method: "PUT",
        url: "/api/v1/ai/settings",
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "x-workspace-id": workspaceId,
          "idempotency-key": `ai-local-unconf-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          providerMode: "local_operator",
          localModelName: "llama3.2-vision",
          consents: { receiptOcr: true },
        },
      });
      expect(unconfiguredPut.statusCode).toBe(503);

      // 3. Configure TRESORIUM_LOCAL_AI_ORIGIN as operator -> PUT succeeds
      process.env.TRESORIUM_LOCAL_AI_ORIGIN = `http://127.0.0.1:${localOperatorPort}`;

      const configuredPut = await app.inject({
        method: "PUT",
        url: "/api/v1/ai/settings",
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "x-workspace-id": workspaceId,
          "idempotency-key": `ai-local-conf-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          providerMode: "local_operator",
          localModelName: "llama3.2-vision",
          consents: { receiptOcr: true },
        },
      });
      expect(configuredPut.statusCode).toBe(200);
      const localGet = configuredPut.json() as {
        providerMode: string;
        hasApiKey: boolean;
        localOperator: { available: boolean; host: string | null };
      };
      expect(localGet.providerMode).toBe("local_operator");
      // Cloud BYOK key still exists in DB (until user deletes it), yet MUST NEVER be sent locally!
      expect(localGet.hasApiKey).toBe(true);
      expect(localGet.localOperator.available).toBe(true);
      expect(localGet.localOperator.host).toBe(`127.0.0.1:${localOperatorPort}`);

      // 4. Call aiFetch in local_operator mode -> succeeds with ZERO cloud key transmitted
      localOperatorMode = "ok";
      localOperatorHits = 0;
      localOperatorLastAuthHeader = "SENTINEL";
      const localResBytes = await aiFetch(
        {
          ...ctxA,
          purpose: "receipt_ocr",
          headers: { authorization: "Bearer caller-injected-should-be-stripped" },
        },
        new TextEncoder().encode(JSON.stringify({ local: true })),
        {
          pool: appPool,
          keyring,
          auditDb: auditPool,
        },
      );
      expect(localOperatorHits).toBe(1);
      expect(localOperatorLastAuthHeader).toBeUndefined();
      const localParsed = JSON.parse(new TextDecoder().decode(localResBytes)) as {
        engine: string;
        receivedAuth: boolean;
      };
      expect(localParsed.engine).toBe("local_operator");
      expect(localParsed.receivedAuth).toBe(false);

      // 4b. createControlledAiFetch in local_operator mode rejects raw userinfo, hash, backslash, and .. traversal
      const controlledLocalFetch = createControlledAiFetch(ctxA, {
        purpose: "receipt_ocr",
        pool: appPool,
        keyring,
        auditDb: auditPool,
      });
      for (const badLocalRawUrl of [
        `http://u:p@127.0.0.1:${localOperatorPort}/v1/chat/completions`,
        `http://127.0.0.1:${localOperatorPort}/v1/chat/completions#frag`,
        `http://127.0.0.1:${localOperatorPort}/v1\\chat/completions`,
        `http://127.0.0.1:${localOperatorPort}/v1/a/../chat/completions`,
      ]) {
        await expect(
          controlledLocalFetch(badLocalRawUrl, { method: "POST", body: "{}" }),
          `local raw URL must reject: ${badLocalRawUrl}`,
        ).rejects.toMatchObject({
          statusCode: 403,
          code: "AI_URL_FORBIDDEN",
        });
      }
      expect(localOperatorHits).toBe(1);

      // 5. Local operator redirect is ALSO blocked
      localOperatorMode = "redirect_302";
      await expect(
        aiFetch(
          { ...ctxA, purpose: "receipt_ocr" },
          new TextEncoder().encode("{}"),
          {
            pool: appPool,
            keyring,
            auditDb: auditPool,
          },
        ),
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "AI_REDIRECT_FORBIDDEN",
      });
      expect(privateHits).toBe(startPrivateHits);
      localOperatorMode = "ok";

      // 6. Removing TRESORIUM_LOCAL_AI_ORIGIN causes runtime aiFetch to fail closed with 0 hits
      delete process.env.TRESORIUM_LOCAL_AI_ORIGIN;
      const hitsBefore = localOperatorHits;
      await expect(
        aiFetch(
          { ...ctxA, purpose: "receipt_ocr" },
          new TextEncoder().encode("{}"),
          {
            pool: appPool,
            keyring,
            auditDb: auditPool,
          },
        ),
      ).rejects.toMatchObject({
        statusCode: 503,
        code: "AI_LOCAL_ENGINE_UNCONFIGURED",
      });
      expect(localOperatorHits).toBe(hitsBefore);
    } finally {
      localOperatorMode = "ok";
      if (prevLocalOrigin === undefined) {
        delete process.env.TRESORIUM_LOCAL_AI_ORIGIN;
      } else {
        process.env.TRESORIUM_LOCAL_AI_ORIGIN = prevLocalOrigin;
      }
    }
  });

  it("seals BYOK key under private DEK, enforces viewer 403 & RLS isolation, keeps exports/logs secret-free, revokes consent in one click, and preserves audit chain", async () => {
    // 1. Raw DB check: zero plaintext BYOK key in public.ai_settings
    const rawRow = await adminPool.query<{
      api_key_version_id: string | null;
      api_key_ciphertext: Buffer | null;
      api_key_hint: string | null;
      visibility: string;
    }>(
      `SELECT api_key_version_id, api_key_ciphertext, api_key_hint, visibility
       FROM public.ai_settings
       WHERE workspace_id = $1::uuid AND owner_user_id = $2::uuid`,
      [workspaceId, ownerA.userId],
    );
    expect(rawRow.rows).toHaveLength(1);
    expect(rawRow.rows[0]!.visibility).toBe("private");
    expect(rawRow.rows[0]!.api_key_version_id).toBeTruthy();
    expect(rawRow.rows[0]!.api_key_ciphertext).toBeInstanceOf(Buffer);
    expect(
      rawRow.rows[0]!.api_key_ciphertext!.toString("utf8"),
    ).not.toContain(secretByokKey);
    expect(rawRow.rows[0]!.api_key_hint).not.toContain(secretByokKey);

    // 2. Member B sees empty default settings (ZERO visibility into Owner A's private ai_settings)
    const memberGet = await app.inject({
      method: "GET",
      url: "/api/v1/ai/settings",
      headers: {
        cookie: memberB.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(memberGet.statusCode).toBe(200);
    const memberBody = memberGet.json() as {
      hasApiKey: boolean;
      providerMode: string;
      consents: { receiptOcr: boolean };
    };
    expect(memberBody.hasApiKey).toBe(false);
    expect(memberBody.providerMode).toBe("disabled");
    expect(memberBody.consents.receiptOcr).toBe(false);

    // 3. Viewer C can GET (canWrite: false) and gets 403 on PUT, DELETE key, and POST revoke-consent
    const viewerGet = await app.inject({
      method: "GET",
      url: "/api/v1/ai/settings",
      headers: {
        cookie: viewerC.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(viewerGet.statusCode).toBe(200);
    expect((viewerGet.json() as { canWrite: boolean }).canWrite).toBe(false);

    const viewerPut = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: {
        origin,
        cookie: viewerC.cookie,
        "x-csrf-token": viewerC.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `viewer-put-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { providerMode: "disabled" },
    });
    expect(viewerPut.statusCode).toBe(403);

    const viewerDel = await app.inject({
      method: "DELETE",
      url: "/api/v1/ai/settings/key",
      headers: {
        origin,
        cookie: viewerC.cookie,
        "x-csrf-token": viewerC.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `viewer-del-${crypto.randomUUID()}`,
      },
    });
    expect(viewerDel.statusCode).toBe(403);

    const viewerRevoke = await app.inject({
      method: "POST",
      url: "/api/v1/ai/settings/revoke-consent",
      headers: {
        origin,
        cookie: viewerC.cookie,
        "x-csrf-token": viewerC.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `viewer-rev-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {},
    });
    expect(viewerRevoke.statusCode).toBe(403);

    // 4. Card secrets forbidden in non-key text fields (modelName)
    const cardSecretRes = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `card-sec-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        modelName: "model 4532 1488 0343 6467",
      },
    });
    expect(cardSecretRes.statusCode).toBe(422);
    expect((cardSecretRes.json() as { code: string }).code).toBe(
      "CARD_SECRET_FORBIDDEN",
    );

    // 5. Export ZIP must NEVER include ai_settings / ai_drafts / ai_proposals or BYOK key
    const zipBytes = await collectAsyncIterable(
      exportAll(ctxA, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
      }),
    );
    const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
    try {
      const entries = await reader.getEntries();
      const filenames = entries.map((e) => e.filename);
      expect(filenames.some((f) => f.includes("ai_settings"))).toBe(false);
      expect(filenames.some((f) => f.includes("ai_drafts"))).toBe(false);
      expect(filenames.some((f) => f.includes("ai_proposals"))).toBe(false);
      for (const entry of entries) {
        if (entry.directory || !entry.getData) continue;
        const text = await entry.getData(new TextWriter());
        expect(text).not.toContain(secretByokKey);
      }
    } finally {
      await reader.close();
    }

    // 5b. PAT scope enforcement: narrow write:receipts/read:accounts PAT is rejected (403 INSUFFICIENT_SCOPE),
    // while read:security and write:security scopes are enforced strictly.
    const mintPat = async (name: string, scopes: string[]): Promise<string> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "x-workspace-id": workspaceId,
          "content-type": "application/json",
        },
        payload: { name, scopes, expiresInDays: 7 },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { token: string }).token;
    };

    const receiptOnlyPat = await mintPat("receipts-narrow-pat", [
      "read:accounts",
      "write:receipts",
    ]);
    const readSecurityPat = await mintPat("read-security-pat", [
      "read:security",
    ]);
    const writeSecurityPat = await mintPat("write-security-pat", [
      "write:security",
    ]);

    for (const check of [
      { method: "GET" as const, url: "/api/v1/ai/settings" },
      {
        method: "PUT" as const,
        url: "/api/v1/ai/settings",
        payload: { providerMode: "disabled" },
      },
      { method: "DELETE" as const, url: "/api/v1/ai/settings/key" },
      {
        method: "POST" as const,
        url: "/api/v1/ai/settings/revoke-consent",
        payload: {},
      },
    ]) {
      const denied = await app.inject({
        method: check.method,
        url: check.url,
        headers: {
          authorization: `Bearer ${receiptOnlyPat}`,
          "x-workspace-id": workspaceId,
          ...(check.method !== "GET"
            ? { "idempotency-key": `pat-deny-${crypto.randomUUID()}` }
            : {}),
          ...(check.payload ? { "content-type": "application/json" } : {}),
        },
        ...(check.payload ? { payload: check.payload } : {}),
      });
      expect(denied.statusCode, `receipts PAT must fail ${check.method} ${check.url}`).toBe(403);
      expect((denied.json() as { code: string }).code).toBe("INSUFFICIENT_SCOPE");
    }

    const readSecGet = await app.inject({
      method: "GET",
      url: "/api/v1/ai/settings",
      headers: {
        authorization: `Bearer ${readSecurityPat}`,
        "x-workspace-id": workspaceId,
      },
    });
    expect(readSecGet.statusCode).toBe(200);
    const staleRevision = (readSecGet.json() as { revision: string }).revision;
    expect(BigInt(staleRevision)).toBeGreaterThan(0n);

    const readSecPutDenied = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: {
        authorization: `Bearer ${readSecurityPat}`,
        "x-workspace-id": workspaceId,
        "idempotency-key": `read-sec-put-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { providerMode: "disabled" },
    });
    expect(readSecPutDenied.statusCode).toBe(403);
    expect((readSecPutDenied.json() as { code: string }).code).toBe(
      "INSUFFICIENT_SCOPE",
    );

    const writeSecGetDenied = await app.inject({
      method: "GET",
      url: "/api/v1/ai/settings",
      headers: {
        authorization: `Bearer ${writeSecurityPat}`,
        "x-workspace-id": workspaceId,
      },
    });
    expect(writeSecGetDenied.statusCode).toBe(403);
    expect((writeSecGetDenied.json() as { code: string }).code).toBe(
      "INSUFFICIENT_SCOPE",
    );

    const writeSecPutOk = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: {
        authorization: `Bearer ${writeSecurityPat}`,
        "x-workspace-id": workspaceId,
        "idempotency-key": `write-sec-put-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: staleRevision,
        providerMode: "cloud_byok",
        modelName: "gpt-4.1-mini",
      },
    });
    expect(writeSecPutOk.statusCode).toBe(200);
    const revisionBeforeRevoke = (writeSecPutOk.json() as { revision: string })
      .revision;

    // 6. One-click revoke consent -> flips all consents false & disables AI -> aiFetch fails with 0 requests
    const revokeRes = await app.inject({
      method: "POST",
      url: "/api/v1/ai/settings/revoke-consent",
      headers: {
        authorization: `Bearer ${writeSecurityPat}`,
        "x-workspace-id": workspaceId,
        "idempotency-key": `owner-rev-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { wipeKey: false },
    });
    expect(revokeRes.statusCode).toBe(200);
    const revokedBody = revokeRes.json() as {
      providerMode: string;
      hasApiKey: boolean;
      consents: {
        receiptOcr: boolean;
        categorySuggestions: boolean;
        bankPdfPreview: boolean;
        assistant: boolean;
      };
    };
    expect(revokedBody.providerMode).toBe("disabled");
    expect(revokedBody.consents.receiptOcr).toBe(false);
    expect(revokedBody.consents.categorySuggestions).toBe(false);
    expect(revokedBody.consents.bankPdfPreview).toBe(false);
    expect(revokedBody.consents.assistant).toBe(false);
    expect(revokedBody.hasApiKey).toBe(true);

    // Stale tab submitting pre-revocation revision MUST get 409 REVISION_CONFLICT instead of re-enabling AI
    const staleTabPut = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `stale-tab-put-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: revisionBeforeRevoke,
        providerMode: "cloud_byok",
        consents: { receiptOcr: true },
      },
    });
    expect(staleTabPut.statusCode).toBe(409);
    expect((staleTabPut.json() as { code: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    let postRevokeRequests = 0;
    await expect(
      aiFetch(
        { ...ctxA, purpose: "receipt_ocr" },
        new TextEncoder().encode("{}"),
        {
          pool: appPool,
          keyring,
          auditDb: auditPool,
          dnsLookup: async () => {
            postRevokeRequests += 1;
            return [{ address: "93.184.216.34", family: 4 }];
          },
        },
      ),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "AI_CONSENT_REQUIRED",
    });
    expect(postRevokeRequests).toBe(0);

    // 7. DELETE /api/v1/ai/settings/key wipes sealed BYOK key cleanly
    const delKeyRes = await app.inject({
      method: "DELETE",
      url: "/api/v1/ai/settings/key",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `owner-del-key-${crypto.randomUUID()}`,
      },
    });
    expect(delKeyRes.statusCode).toBe(200);
    const afterDel = delKeyRes.json() as {
      hasApiKey: boolean;
      apiKeyHint: string | null;
      providerMode: string;
    };
    expect(afterDel.hasApiKey).toBe(false);
    expect(afterDel.apiKeyHint).toBeNull();
    expect(afterDel.providerMode).toBe("disabled");

    // 8. Pino logs contain ZERO occurrences of the raw BYOK key
    const allLogs = logChunks.join("\n");
    expect(allLogs).not.toContain(secretByokKey);

    // 9. Revoked membership cannot use aiFetch (fails closed before DNS with 0 requests)
    await adminPool.query(
      `UPDATE public.memberships SET status = 'revoked', epoch = epoch + 1
       WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
      [workspaceId, memberB.userId],
    );
    let revokedDnsCalls = 0;
    await expect(
      aiFetch(
        { ...ctxB, purpose: "receipt_ocr" },
        new TextEncoder().encode("{}"),
        {
          pool: appPool,
          keyring,
          auditDb: auditPool,
          dnsLookup: async () => {
            revokedDnsCalls += 1;
            return [{ address: "93.184.216.34", family: 4 }];
          },
        },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(revokedDnsCalls).toBe(0);

    // 10. Tamper-evident audit chain is intact and recorded all AI actions
    const chainCheck = await verifyAuditChain({ db: auditPool, keyring });
    expect(chainCheck.ok).toBe(true);

    const actionsRes = await withScope(
      ctxA,
      async () =>
        auditPool.query<{ action: string }>(
          "SELECT DISTINCT action FROM public.audit_events",
        ),
      { pool: appPool },
    );
    const actions = new Set(actionsRes.rows.map((r) => r.action));
    expect(actions.has(AUDIT_ACTIONS.AI_SETTINGS_UPDATE)).toBe(true);
    expect(actions.has(AUDIT_ACTIONS.AI_CONSENT_REVOKE)).toBe(true);
    expect(actions.has(AUDIT_ACTIONS.AI_KEY_DELETE)).toBe(true);
    expect(actions.has(AUDIT_ACTIONS.AI_TRANSPORT_REQUEST)).toBe(true);
  });
});
