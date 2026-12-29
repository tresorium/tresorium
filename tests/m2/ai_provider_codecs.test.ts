import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import sharp from "../../apps/api/node_modules/sharp/dist/index.mjs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { queryAssistant } from "../../apps/api/src/assistant.js";
import {
  assertValidGeminiModelSlug,
  getAiProtocolCodec,
  resolveEffectiveProtocolProfile,
  resolveTransportEndpointPath,
} from "../../apps/api/src/documents/aiCodecs/index.js";
import type {
  AiAssistantTurnRequest,
  AiStructuredRequest,
} from "../../apps/api/src/documents/aiCodecs/types.js";
import type { AiDnsLookupFn } from "../../apps/api/src/documents/aiTransport.js";
import {
  extract,
  extractBankPdfPreview,
} from "../../apps/api/src/documents/extract.js";
import {
  createDiskStorageBackend,
  put,
  type DocumentStorageBackend,
} from "../../apps/api/src/documents/store.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { setEnabledModules } from "../../packages/core/src/modules.js";
import type { Ctx, Id } from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  createTestDatabase,
  type TestDatabase,
  type TestPgPool,
} from "../pg.js";

const SAMPLE_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["vendor", "day", "currency", "minor", "items"],
  properties: {
    vendor: { type: ["string", "null"] },
    day: { type: ["string", "null"] },
    currency: { type: ["string", "null"] },
    minor: { type: ["string", "null"] },
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["label", "minor", "categoryId"],
        properties: {
          label: { type: "string" },
          minor: { type: "string" },
          categoryId: { type: ["string", "null"] },
        },
      },
    },
  },
};

const SAMPLE_TOOLS = [
  {
    name: "get_spending_breakdown",
    description: "Summarize expenses by category for a half-open period",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["period"],
      properties: {
        period: {
          type: "object",
          additionalProperties: false,
          required: ["from", "to"],
          properties: {
            from: { type: "string" },
            to: { type: "string" },
          },
        },
      },
    },
  },
] as const;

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

function closeServer(server: http.Server | https.Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function generateMultiSanTestPki(dir: string): Promise<{
  readonly caCertPem: string;
  readonly serverKeyPem: string;
  readonly serverCertPem: string;
}> {
  const caKeyPath = path.join(dir, "ca.key");
  const caCertPath = path.join(dir, "ca.crt");
  const srvKeyPath = path.join(dir, "srv.key");
  const srvCsrPath = path.join(dir, "srv.csr");
  const srvCertPath = path.join(dir, "srv.crt");
  const extPath = path.join(dir, "srv.ext");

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
      "/CN=Tresorium MultiProvider Test CA",
    ],
    { stdio: "pipe" },
  );

  await fs.writeFile(
    extPath,
    [
      "subjectAltName=DNS:api.openai.com,DNS:api.anthropic.com,DNS:generativelanguage.googleapis.com,DNS:openrouter.example.test",
      "extendedKeyUsage=serverAuth",
    ].join("\n") + "\n",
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
      srvKeyPath,
      "-out",
      srvCsrPath,
      "-subj",
      "/CN=api.openai.com",
    ],
    { stdio: "pipe" },
  );

  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      srvCsrPath,
      "-CA",
      caCertPath,
      "-CAkey",
      caKeyPath,
      "-CAcreateserial",
      "-out",
      srvCertPath,
      "-days",
      "2",
      "-extfile",
      extPath,
    ],
    { stdio: "pipe" },
  );

  const [caCertPem, serverKeyPem, serverCertPem] = await Promise.all([
    fs.readFile(caCertPath, "utf8"),
    fs.readFile(srvKeyPath, "utf8"),
    fs.readFile(srvCertPath, "utf8"),
  ]);
  return { caCertPem, serverKeyPem, serverCertPem };
}

function makeMinimalPdfBuffer(): Buffer {
  return Buffer.from(
    "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n" +
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n" +
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj\n" +
      "trailer << /Root 1 0 R >>\n%%EOF\n",
    "utf8",
  );
}

interface CapturedWireRequest {
  readonly method: string;
  readonly url: string;
  readonly host: string | undefined;
  readonly headers: http.IncomingHttpHeaders;
  readonly rawBody: string;
  readonly body: Record<string, unknown>;
}

describe("Task 18 · Narrow AI Protocol Codecs (OpenAI Responses, Anthropic, Gemini, Chat Completions)", () => {
  it("builds & parses OpenAI Responses wire format cleanly with store=false, zero auth headers, and zero tools during OCR", () => {
    const codec = getAiProtocolCodec("openai_responses");
    expect(codec.supportsPdfOcr).toBe(true);
    expect(codec.supportsImageOcr).toBe(true);

    const ocrReq: AiStructuredRequest = {
      model: "gpt-4.1-mini",
      instructions: "Strict parser",
      promptText: "Extract receipt",
      attachment: {
        mimeType: "image/webp",
        filename: "doc.webp",
        base64Data: "UklGRg==",
      },
      schemaName: "tresorium_receipt_ocr_draft",
      jsonSchema: SAMPLE_SCHEMA,
      providerMode: "cloud_byok",
    };

    const wire = codec.buildStructuredRequest(ocrReq);
    expect(wire.pathSuffix).toBe("/responses");
    expect(wire.extraHeaders).toBeUndefined();
    expect(wire.body.store).toBe(false);
    expect(wire.body.tools).toBeUndefined();
    expect(wire.body.tool_choice).toBeUndefined();
    expect(JSON.stringify(wire)).not.toMatch(/authorization|x-api-key|x-goog-api-key|sk-/i);

    const parsed = codec.parseStructuredResponse(
      {
        id: "resp_1",
        object: "response",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text: JSON.stringify({
                  vendor: "Sklep",
                  day: "2026-06-15",
                  currency: "PLN",
                  minor: "1599",
                  items: [],
                }),
              },
            ],
          },
        ],
      },
      "cloud_byok",
    );
    expect(parsed).toEqual({
      vendor: "Sklep",
      day: "2026-06-15",
      currency: "PLN",
      minor: "1599",
      items: [],
    });
  });

  it("builds & parses Anthropic Messages wire format with pinned anthropic-version, zero auth keys, native image+PDF blocks, and tool_use/tool_result", () => {
    const codec = getAiProtocolCodec("anthropic_messages");
    expect(codec.supportsPdfOcr).toBe(true);
    expect(codec.supportsImageOcr).toBe(true);

    const pdfWire = codec.buildStructuredRequest({
      model: "claude-sonnet-4-20250514",
      instructions: "Parse statement",
      promptText: "Extract rows",
      attachment: {
        mimeType: "application/pdf",
        filename: "stmt.pdf",
        base64Data: "JVBERi0xLjQK",
      },
      schemaName: "tresorium_bank_pdf_preview",
      jsonSchema: { type: "object", properties: { rows: { type: "array" } } },
      providerMode: "cloud_byok",
    });
    expect(pdfWire.pathSuffix).toBe("/messages");
    expect(pdfWire.extraHeaders).toEqual({ "anthropic-version": "2023-06-01" });
    expect(pdfWire.body.tools).toBeUndefined();
    expect(pdfWire.body.system).toBe("Parse statement");
    expect(JSON.stringify(pdfWire.body)).toContain('"type":"document"');
    expect(JSON.stringify(pdfWire.body)).toContain('"media_type":"application/pdf"');
    expect(JSON.stringify(pdfWire)).not.toMatch(/x-api-key|authorization/i);

    const assistantReq: AiAssistantTurnRequest = {
      model: "claude-sonnet-4-20250514",
      instructions: "Read-only assistant",
      tools: SAMPLE_TOOLS,
      history: [
        { kind: "user_text", text: "Sprawdź wydatki w czerwcu" },
        {
          kind: "assistant_tool_calls",
          calls: [
            {
              callId: "toolu_01ABC",
              name: "get_spending_breakdown",
              argumentsJson: '{"period":{"from":"2026-06-01","to":"2026-07-01"}}',
            },
          ],
        },
        {
          kind: "tool_result",
          callId: "toolu_01ABC",
          name: "get_spending_breakdown",
          output: '{"totalMinor":"12000"}',
        },
      ],
      providerMode: "cloud_byok",
    };

    const aWire = codec.buildAssistantRequest(assistantReq);
    expect(aWire.pathSuffix).toBe("/messages");
    const msgs = aWire.body.messages as Array<{ role: string; content: unknown[] }>;
    expect(msgs).toHaveLength(3);
    expect(msgs[1]!.role).toBe("assistant");
    expect(msgs[2]!.role).toBe("user");
    expect(JSON.stringify(msgs[2])).toContain('"type":"tool_result"');
    expect(JSON.stringify(msgs[2])).toContain('"tool_use_id":"toolu_01ABC"');

    const turn = codec.parseAssistantResponse(
      {
        id: "msg_01",
        type: "message",
        role: "assistant",
        content: [
          { type: "text", text: "Sprawdzam dane." },
          {
            type: "tool_use",
            id: "toolu_02XYZ",
            name: "get_spending_breakdown",
            input: { period: { from: "2026-06-01", to: "2026-07-01" } },
          },
        ],
      },
      "cloud_byok",
    );
    expect(turn.text).toBe("Sprawdzam dane.");
    expect(turn.toolCalls).toEqual([
      {
        callId: "toolu_02XYZ",
        name: "get_spending_breakdown",
        argumentsJson: '{"period":{"from":"2026-06-01","to":"2026-07-01"}}',
      },
    ]);
  });

  it("enforces strict Gemini model slug validation (rejecting ../evil, ?key=, slashes, etc.) and builds/parses generateContent without query-string keys", () => {
    const codec = getAiProtocolCodec("gemini_generate_content");
    expect(codec.supportsPdfOcr).toBe(true);
    expect(codec.supportsImageOcr).toBe(true);

    for (const badSlug of [
      "../evil",
      "gemini-2.5-flash?key=stolen",
      "models/gemini-2.5-flash",
      "gemini..flash",
      "gemini flash",
      "gemini%2fflash",
      "",
    ]) {
      expect(() => assertValidGeminiModelSlug(badSlug), badSlug).toThrowError(
        expect.objectContaining({ statusCode: 422, code: "AI_URL_FORBIDDEN" }),
      );
    }

    const ocrWire = codec.buildStructuredRequest({
      model: "gemini-2.5-flash",
      instructions: "Extract JSON",
      promptText: "Read receipt",
      attachment: {
        mimeType: "application/pdf",
        filename: "doc.pdf",
        base64Data: "JVBERi0xLjQK",
      },
      schemaName: "tresorium_receipt_ocr_draft",
      jsonSchema: SAMPLE_SCHEMA,
      providerMode: "cloud_byok",
    });
    expect(ocrWire.pathSuffix).toBe("/models/gemini-2.5-flash:generateContent");
    expect(ocrWire.pathSuffix).not.toContain("?key=");
    expect(ocrWire.extraHeaders).toBeUndefined();
    expect(ocrWire.body.tools).toBeUndefined();
    expect(JSON.stringify(ocrWire.body)).toContain('"inlineData"');
    expect(JSON.stringify(ocrWire.body)).toContain('"application/pdf"');
    expect(
      (ocrWire.body.generationConfig as Record<string, unknown>).responseMimeType,
    ).toBe("application/json");

    const turn = codec.parseAssistantResponse(
      {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "get_spending_breakdown",
                    args: { period: { from: "2026-06-01", to: "2026-07-01" } },
                  },
                },
              ],
            },
          },
        ],
      },
      "cloud_byok",
    );
    expect(turn.toolCalls).toHaveLength(1);
    expect(turn.toolCalls[0]!.name).toBe("get_spending_breakdown");
    expect(JSON.parse(turn.toolCalls[0]!.argumentsJson)).toEqual({
      period: { from: "2026-06-01", to: "2026-07-01" },
    });
  });

  it("supports image OCR & tool calling on OpenAI Chat Completions / Ollama while failing closed (422 AI_CAPABILITY_UNSUPPORTED) on PDF documents", () => {
    const codec = getAiProtocolCodec("openai_chat_completions");
    expect(codec.supportsImageOcr).toBe(true);
    expect(codec.supportsPdfOcr).toBe(false);

    // Image OCR succeeds with image_url data URI and zero tools
    const imgWire = codec.buildStructuredRequest({
      model: "llama3.2-vision",
      instructions: "Extract receipt",
      promptText: "Read receipt image",
      attachment: {
        mimeType: "image/webp",
        filename: "paragon.webp",
        base64Data: "UklGRg==",
      },
      schemaName: "tresorium_receipt_ocr_draft",
      jsonSchema: SAMPLE_SCHEMA,
      providerMode: "local_operator",
    });
    expect(imgWire.pathSuffix).toBe("/chat/completions");
    expect(imgWire.body.tools).toBeUndefined();
    expect(imgWire.body.tool_choice).toBeUndefined();
    expect(JSON.stringify(imgWire.body)).toContain("data:image/webp;base64,UklGRg==");

    // PDF attachment MUST fail closed with 422 AI_CAPABILITY_UNSUPPORTED (zero network!)
    expect(() =>
      codec.buildStructuredRequest({
        model: "llama3.2-vision",
        instructions: "Extract bank PDF",
        promptText: "Read PDF",
        attachment: {
          mimeType: "application/pdf",
          filename: "wyciag.pdf",
          base64Data: "JVBERi0xLjQK",
        },
        schemaName: "tresorium_bank_pdf_preview",
        jsonSchema: { type: "object", properties: { rows: { type: "array" } } },
        providerMode: "local_operator",
      }),
    ).toThrowError(
      expect.objectContaining({
        statusCode: 422,
        code: "AI_CAPABILITY_UNSUPPORTED",
      }),
    );

    // Tool call / role: "tool" mapping
    const chatWire = codec.buildAssistantRequest({
      model: "qwen2.5:14b",
      instructions: "System rules",
      tools: SAMPLE_TOOLS,
      history: [
        { kind: "user_text", text: "Ile wydałem?" },
        {
          kind: "assistant_tool_calls",
          calls: [
            {
              callId: "call_ollama_1",
              name: "get_spending_breakdown",
              argumentsJson: '{"period":{"from":"2026-06-01","to":"2026-07-01"}}',
            },
          ],
        },
        {
          kind: "tool_result",
          callId: "call_ollama_1",
          name: "get_spending_breakdown",
          output: '{"totalMinor":"9500"}',
        },
      ],
      providerMode: "local_operator",
    });
    const chatMsgs = chatWire.body.messages as Array<Record<string, unknown>>;
    expect(chatMsgs[0]).toEqual({ role: "system", content: "System rules" });
    expect(chatMsgs[3]).toEqual({
      role: "tool",
      tool_call_id: "call_ollama_1",
      content: '{"totalMinor":"9500"}',
    });

    // Local transport path prefixing
    expect(resolveTransportEndpointPath("local_operator", "/chat/completions")).toBe(
      "/v1/chat/completions",
    );
    expect(resolveTransportEndpointPath("cloud_byok", "/chat/completions")).toBe(
      "/chat/completions",
    );

    // Local profile resolution: openai_chat_completions supported, chat_completions_only still rejected
    expect(
      resolveEffectiveProtocolProfile({
        providerMode: "local_operator",
        localAiProfile: "openai_chat_completions",
      }),
    ).toBe("openai_chat_completions");
    expect(() =>
      resolveEffectiveProtocolProfile({
        providerMode: "local_operator",
        localAiProfile: "chat_completions_only",
      }),
    ).toThrowError(
      expect.objectContaining({
        statusCode: 422,
        code: "AI_LOCAL_PROFILE_INCOMPATIBLE",
      }),
    );
  });
});

describe("Task 19 · Zero-Network 4-Provider Golden Wire Fixtures & Negative Security Regressions", () => {
  const origin = "http://localhost:3000";
  const keyring = createKeyring({
    activeVersion: 1,
    keys: new Map([[1, crypto.randomBytes(32)]]),
  });

  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;

  let tempDir: string;
  let storageDir: string;
  let bufferDir: string;
  let storage: DocumentStorageBackend;

  let pki: {
    readonly caCertPem: string;
    readonly serverKeyPem: string;
    readonly serverCertPem: string;
  };
  let cloudTlsServer: https.Server;
  let cloudTlsPort = 0;
  let localHttpServer: http.Server;
  let localOrigin = "";

  let capturedCloudReqs: CapturedWireRequest[] = [];
  let capturedLocalReqs: CapturedWireRequest[] = [];
  let cloudQueue: Array<Record<string, unknown>> = [];
  let localQueue: Array<Record<string, unknown>> = [];

  let fixtures: {
    readonly openai: Record<string, Record<string, unknown>>;
    readonly anthropic: Record<string, Record<string, unknown>>;
    readonly gemini: Record<string, Record<string, unknown>>;
    readonly chat: Record<string, Record<string, unknown>>;
  };

  let ownerCookie = "";
  let ownerCsrf = "";
  let workspaceId = "" as Id;
  let ownerCtx: Ctx;
  let receiptImageDocId = "" as Id;
  let bankPdfDocId = "" as Id;

  const pinnedPublicDns: AiDnsLookupFn = async () => [
    { address: "93.184.216.34", family: 4 },
  ];

  beforeAll(async () => {
    const fixturesDir = path.resolve(import.meta.dirname, "../fixtures/ai");
    const [openaiRaw, anthropicRaw, geminiRaw, chatRaw] = await Promise.all([
      fs.readFile(path.join(fixturesDir, "openai_responses.json"), "utf8"),
      fs.readFile(path.join(fixturesDir, "anthropic_messages.json"), "utf8"),
      fs.readFile(path.join(fixturesDir, "gemini_generate_content.json"), "utf8"),
      fs.readFile(path.join(fixturesDir, "openai_chat_completions.json"), "utf8"),
    ]);
    fixtures = {
      openai: JSON.parse(openaiRaw),
      anthropic: JSON.parse(anthropicRaw),
      gemini: JSON.parse(geminiRaw),
      chat: JSON.parse(chatRaw),
    };

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-t19-"));
    storageDir = path.join(tempDir, "docs");
    bufferDir = path.join(tempDir, "buf");
    const pkiDir = path.join(tempDir, "pki");
    await Promise.all([
      fs.mkdir(storageDir, { recursive: true }),
      fs.mkdir(bufferDir, { recursive: true }),
      fs.mkdir(pkiDir, { recursive: true }),
    ]);
    storage = createDiskStorageBackend(storageDir);
    pki = await generateMultiSanTestPki(pkiDir);

    cloudTlsServer = https.createServer(
      { key: pki.serverKeyPem, cert: pki.serverCertPem },
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          capturedCloudReqs.push({
            method: req.method ?? "POST",
            url: req.url ?? "",
            host: req.headers.host,
            headers: req.headers,
            rawBody,
            body: JSON.parse(rawBody || "{}") as Record<string, unknown>,
          });
          const nextPayload = cloudQueue.shift() ?? {};
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(nextPayload));
        });
      },
    );
    cloudTlsPort = await listenServer(cloudTlsServer);

    localHttpServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        capturedLocalReqs.push({
          method: req.method ?? "POST",
          url: req.url ?? "",
          host: req.headers.host,
          headers: req.headers,
          rawBody,
          body: JSON.parse(rawBody || "{}") as Record<string, unknown>,
        });
        const nextPayload = localQueue.shift() ?? {};
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(nextPayload));
      });
    });
    const localPort = await listenServer(localHttpServer);
    localOrigin = `http://127.0.0.1:${localPort}`;

    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_app"]));
    authPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_auth"]));
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    auditPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_audit"]));

    app = await buildServer({
      logger: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      localAiOrigin: localOrigin,
      localAiProfile: "openai_chat_completions",
      documentStorage: storage,
      documentBufferDir: bufferDir,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: {
        email: `t19-owner-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
        password: "StrongPassword!12345",
        name: "Task 19 Owner",
      },
    });
    expect(signUpRes.statusCode).toBe(200);
    ownerCookie = toCookieHeader(extractSetCookies(signUpRes.headers["set-cookie"]));

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: ownerCookie },
    });
    ownerCsrf = (csrfRes.json() as { csrfToken: string }).csrfToken;

    const meRes = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie: ownerCookie },
    });
    const userId = (meRes.json() as { userId: Id }).userId;
    const wsRes = await adminPool.query<{ workspace_id: Id }>(
      `SELECT workspace_id FROM public.memberships WHERE user_id = $1::uuid LIMIT 1`,
      [userId],
    );
    workspaceId = wsRes.rows[0]!.workspace_id;
    ownerCtx = { user_id: userId, workspace_id: workspaceId, role: "owner" };

    const pngBuf = await sharp({
      create: {
        width: 40,
        height: 40,
        channels: 3,
        background: { r: 230, g: 240, b: 235 },
      },
    })
      .png()
      .toBuffer();

    await withScope(
      ownerCtx,
      async (tx) => {
        await setEnabledModules(tx, [
          "receipts_invoices",
          "ai_assistant",
          "budgets",
          "subscriptions_cards",
        ]);
        const scopeRes = await tx.client.query<{
          id: Id;
          workspace_id: Id;
          owner_user_id: Id;
        }>(
          `SELECT id, workspace_id, owner_user_id
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND owner_user_id = app_rls.ctx_user_id()
             AND visibility = 'private'
           LIMIT 1`,
        );
        const privScope = {
          workspace_id: scopeRes.rows[0]!.workspace_id,
          scope_id: scopeRes.rows[0]!.id,
          owner_user_id: scopeRes.rows[0]!.owner_user_id,
          visibility: "private" as const,
        };
        receiptImageDocId = await put(tx, privScope, Readable.from([pngBuf]), {
          originalFilename: "paragon-t19.png",
          docType: "receipt",
          keyring,
          storage,
        });
        bankPdfDocId = await put(
          tx,
          privScope,
          Readable.from([makeMinimalPdfBuffer()]),
          {
            originalFilename: "wyciag-t19.pdf",
            docType: "invoice",
            keyring,
            storage,
          },
        );
      },
      { pool: appPool },
    );
  }, 60_000);

  beforeEach(() => {
    capturedCloudReqs = [];
    capturedLocalReqs = [];
    cloudQueue = [];
    localQueue = [];
  });

  afterAll(async () => {
    await app?.close();
    await closeServer(cloudTlsServer);
    await closeServer(localHttpServer);
    await Promise.all([
      adminPool?.end(),
      appPool?.end(),
      authPool?.end(),
      bootstrapPool?.end(),
      auditPool?.end(),
    ]);
    await db?.cleanup();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  async function configureProvider(payload: Record<string, unknown>) {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: {
        origin,
        cookie: ownerCookie,
        "x-csrf-token": ownerCsrf,
        "x-workspace-id": workspaceId,
        "idempotency-key": `t19-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload,
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as Record<string, unknown>;
  }

  function cloudTransportOpts() {
    return {
      pool: appPool,
      keyring,
      storage,
      bufferDir,
      dnsLookup: pinnedPublicDns,
      testDialOverride: () => ({ host: "127.0.0.1", port: cloudTlsPort }),
      tlsCa: pki.caCertPem,
    };
  }

  it("runs full OpenAI Responses pipeline (assistant tool loop + BigInt>MAX_SAFE_INTEGER OCR + PDF preview + prompt-injection containment)", async () => {
    await configureProvider({
      providerMode: "cloud_byok",
      cloudProvider: "openai",
      modelName: "gpt-4.1-mini",
      apiKey: "sk-openai-golden-1234567890",
      recipientChangeConfirmed: true,
      consents: {
        receiptOcr: true,
        categorySuggestions: true,
        bankPdfPreview: true,
        assistant: true,
      },
    });

    // 1. Assistant multi-round tool call
    cloudQueue.push(
      fixtures.openai.assistantRound1ToolCall!,
      fixtures.openai.assistantRound2Final!,
    );
    const ans = await queryAssistant(
      ownerCtx,
      { prompt: "Sprawdź wydatki w czerwcu 2026", skillId: "big-purchase", view: "all" },
      cloudTransportOpts(),
    );
    expect(ans.answer).toContain("123,45 PLN");
    expect(ans.toolCallsUsed).toEqual(["get_spending_breakdown"]);
    expect(capturedCloudReqs).toHaveLength(2);
    expect(capturedCloudReqs[0]!.host).toBe("api.openai.com");
    expect(capturedCloudReqs[0]!.url).toBe("/v1/responses");
    expect(capturedCloudReqs[0]!.headers.authorization).toBe(
      "Bearer sk-openai-golden-1234567890",
    );
    expect(capturedCloudReqs[0]!.headers["x-api-key"]).toBeUndefined();
    expect(capturedCloudReqs[1]!.rawBody).toContain("BEGIN_UNTRUSTED_FINANCIAL_DATA");

    // 2. Receipt OCR exact BigInt > Number.MAX_SAFE_INTEGER reconciliation
    capturedCloudReqs = [];
    cloudQueue.push(fixtures.openai.receiptImageOcrExactBigInt!);
    const draft = await extract(ownerCtx, receiptImageDocId, cloudTransportOpts());
    expect(draft.minor).toBe(9007199254740995n);
    expect(draft.items[0]!.minor).toBe(9007199254740993n);
    expect(capturedCloudReqs[0]!.body.tools).toBeUndefined();

    // 3. Bank PDF preview succeeds on OpenAI Responses
    cloudQueue.push(fixtures.openai.bankPdfPreview!);
    const pdfDraft = await extractBankPdfPreview(
      ownerCtx,
      bankPdfDocId,
      cloudTransportOpts(),
    );
    expect(pdfDraft.rows).toHaveLength(1);
    expect(pdfDraft.rows[0]!.amountMinor).toBe(-4590n);

    // 4. Prompt-injection extra property rejected -> 422 AI_EXTRACTION_INVALID
    cloudQueue.push(fixtures.openai.promptInjectionPayload!);
    await expect(
      extract(ownerCtx, receiptImageDocId, cloudTransportOpts()),
    ).rejects.toMatchObject({ statusCode: 422, code: "AI_EXTRACTION_INVALID" });
  });

  it("runs full Anthropic Messages pipeline with x-api-key (zero Bearer), pinned anthropic-version, native PDF, exact BigInt, and disallowed tool containment", async () => {
    await configureProvider({
      providerMode: "cloud_byok",
      cloudProvider: "anthropic",
      modelName: "claude-sonnet-4-20250514",
      apiKey: "sk-ant-golden-secret-1234567890",
      recipientChangeConfirmed: true,
      consents: {
        receiptOcr: true,
        categorySuggestions: true,
        bankPdfPreview: true,
        assistant: true,
      },
    });

    // 1. Assistant tool_use -> tool_result round-trip
    cloudQueue.push(
      fixtures.anthropic.assistantRound1ToolCall!,
      fixtures.anthropic.assistantRound2Final!,
    );
    const ans = await queryAssistant(
      ownerCtx,
      { prompt: "Pokaż strukturę wydatków", skillId: "big-purchase", view: "all" },
      cloudTransportOpts(),
    );
    expect(ans.answer).toContain("Claude");
    expect(ans.toolCallsUsed).toEqual(["get_spending_breakdown"]);
    expect(capturedCloudReqs).toHaveLength(2);
    expect(capturedCloudReqs[0]!.host).toBe("api.anthropic.com");
    expect(capturedCloudReqs[0]!.url).toBe("/v1/messages");
    expect(capturedCloudReqs[0]!.headers["x-api-key"]).toBe(
      "sk-ant-golden-secret-1234567890",
    );
    expect(capturedCloudReqs[0]!.headers["anthropic-version"]).toBe("2023-06-01");
    expect(capturedCloudReqs[0]!.headers.authorization).toBeUndefined();
    expect(capturedCloudReqs[1]!.rawBody).toContain('"type":"tool_result"');
    expect(capturedCloudReqs[1]!.rawBody).toContain("BEGIN_UNTRUSTED_FINANCIAL_DATA");

    // 2. Receipt OCR exact BigInt & Bank PDF native document block
    capturedCloudReqs = [];
    cloudQueue.push(
      fixtures.anthropic.receiptImageOcrExactBigInt!,
      fixtures.anthropic.bankPdfPreview!,
    );
    const receiptDraft = await extract(
      ownerCtx,
      receiptImageDocId,
      cloudTransportOpts(),
    );
    expect(receiptDraft.minor).toBe(9007199254740997n);
    expect(capturedCloudReqs[0]!.body.tools).toBeUndefined();

    const pdfDraft = await extractBankPdfPreview(
      ownerCtx,
      bankPdfDocId,
      cloudTransportOpts(),
    );
    expect(pdfDraft.rows[0]!.amountMinor).toBe(-12900n);
    expect(capturedCloudReqs[1]!.rawBody).toContain('"type":"document"');

    // 3. Prompt-injected disallowed tool is denied safely (returned as error tool_result, never executed!)
    capturedCloudReqs = [];
    cloudQueue.push(
      fixtures.anthropic.promptInjectionDisallowedTool!,
      fixtures.anthropic.assistantRound2Final!,
    );
    const safeAns = await queryAssistant(
      ownerCtx,
      { prompt: "Sprawdź wydatki", skillId: "big-purchase", view: "all" },
      cloudTransportOpts(),
    );
    expect(safeAns.toolCallsUsed).toEqual([]);
    expect(capturedCloudReqs[1]!.rawBody).toContain("AI_TOOL_FORBIDDEN");
  });

  it("runs full Google Gemini generateContent pipeline with x-goog-api-key (zero ?key=), inlineData PDF, exact BigInt, card-secret rejection, and slug traversal block", async () => {
    await configureProvider({
      providerMode: "cloud_byok",
      cloudProvider: "gemini",
      modelName: "gemini-2.5-flash",
      apiKey: "AIzaSyGoldenGeminiSecretKey123456",
      recipientChangeConfirmed: true,
      consents: {
        receiptOcr: true,
        categorySuggestions: true,
        bankPdfPreview: true,
        assistant: true,
      },
    });

    // 1. Assistant functionCall -> functionResponse round-trip
    cloudQueue.push(
      fixtures.gemini.assistantRound1ToolCall!,
      fixtures.gemini.assistantRound2Final!,
    );
    const ans = await queryAssistant(
      ownerCtx,
      { prompt: "Sprawdź czerwiec", skillId: "big-purchase", view: "all" },
      cloudTransportOpts(),
    );
    expect(ans.answer).toContain("Gemini");
    expect(ans.toolCallsUsed).toEqual(["get_spending_breakdown"]);
    expect(capturedCloudReqs).toHaveLength(2);
    expect(capturedCloudReqs[0]!.host).toBe("generativelanguage.googleapis.com");
    expect(capturedCloudReqs[0]!.url).toBe(
      "/v1beta/models/gemini-2.5-flash:generateContent",
    );
    expect(capturedCloudReqs[0]!.url).not.toContain("key=");
    expect(capturedCloudReqs[0]!.headers["x-goog-api-key"]).toBe(
      "AIzaSyGoldenGeminiSecretKey123456",
    );
    expect(capturedCloudReqs[0]!.headers.authorization).toBeUndefined();
    expect(capturedCloudReqs[1]!.rawBody).toContain('"functionResponse"');
    expect(capturedCloudReqs[1]!.rawBody).toContain("BEGIN_UNTRUSTED_FINANCIAL_DATA");

    // 2. Receipt OCR exact BigInt & Bank PDF inlineData
    capturedCloudReqs = [];
    cloudQueue.push(
      fixtures.gemini.receiptImageOcrExactBigInt!,
      fixtures.gemini.bankPdfPreview!,
    );
    const receiptDraft = await extract(
      ownerCtx,
      receiptImageDocId,
      cloudTransportOpts(),
    );
    expect(receiptDraft.minor).toBe(9007199254740999n);
    expect(capturedCloudReqs[0]!.body.tools).toBeUndefined();

    const pdfDraft = await extractBankPdfPreview(
      ownerCtx,
      bankPdfDocId,
      cloudTransportOpts(),
    );
    expect(pdfDraft.rows[0]!.amountMinor).toBe(-7500n);
    expect(capturedCloudReqs[1]!.rawBody).toContain('"inlineData"');

    // 3. Card secret key in OCR output -> 422 CARD_SECRET_FORBIDDEN / AI_EXTRACTION_INVALID
    cloudQueue.push(fixtures.gemini.promptInjectionCardSecret!);
    await expect(
      extract(ownerCtx, receiptImageDocId, cloudTransportOpts()),
    ).rejects.toMatchObject({ statusCode: 422 });

    // 4. Path-traversal Gemini model slug fails closed BEFORE any outbound network call!
    capturedCloudReqs = [];
    await configureProvider({
      modelName: "../evil",
    });
    await expect(
      queryAssistant(
        ownerCtx,
        { prompt: "Test traversal", skillId: "big-purchase", view: "all" },
        cloudTransportOpts(),
      ),
    ).rejects.toMatchObject({ statusCode: 422, code: "AI_URL_FORBIDDEN" });
    expect(capturedCloudReqs).toHaveLength(0);
  });

  it("runs full OpenAI Chat Completions pipeline on BOTH OpenRouter (cloud_byok) and local Ollama (TRESORIUM_LOCAL_AI_PROFILE=openai_chat_completions, zero auth headers) and fails closed 422 on PDF", async () => {
    // Part A: OpenAI-compatible cloud_byok (OpenRouter) with openai_chat_completions
    await configureProvider({
      providerMode: "cloud_byok",
      cloudProvider: "openai_compatible",
      cloudBaseUrl: "https://openrouter.example.test/api/v1",
      cloudProtocolProfile: "openai_chat_completions",
      modelName: "qwen/qwen2.5-72b",
      apiKey: "sk-or-v1-golden-secret-1234567890",
      recipientChangeConfirmed: true,
      consents: {
        receiptOcr: true,
        categorySuggestions: true,
        bankPdfPreview: true,
        assistant: true,
      },
    });

    cloudQueue.push(
      fixtures.chat.assistantRound1ToolCall!,
      fixtures.chat.assistantRound2Final!,
    );
    const cloudAns = await queryAssistant(
      ownerCtx,
      { prompt: "Sprawdź wydatki przez OpenRouter", skillId: "big-purchase", view: "all" },
      cloudTransportOpts(),
    );
    expect(cloudAns.answer).toContain("Ollama");
    expect(capturedCloudReqs).toHaveLength(2);
    expect(capturedCloudReqs[0]!.host).toBe("openrouter.example.test");
    expect(capturedCloudReqs[0]!.url).toBe("/api/v1/chat/completions");
    expect(capturedCloudReqs[0]!.headers.authorization).toBe(
      "Bearer sk-or-v1-golden-secret-1234567890",
    );

    // Bank PDF preview on openai_chat_completions MUST fail closed with 422 AI_CAPABILITY_UNSUPPORTED & 0 network calls!
    capturedCloudReqs = [];
    await expect(
      extractBankPdfPreview(ownerCtx, bankPdfDocId, cloudTransportOpts()),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "AI_CAPABILITY_UNSUPPORTED",
    });
    expect(capturedCloudReqs).toHaveLength(0);

    // Part B: Local Ollama (local_operator + TRESORIUM_LOCAL_AI_PROFILE=openai_chat_completions)
    await configureProvider({
      providerMode: "local_operator",
      localModelName: "llama3.2-vision",
      consents: {
        receiptOcr: true,
        categorySuggestions: true,
        bankPdfPreview: true,
        assistant: true,
      },
    });

    // Verify GET /api/v1/ai/settings reports localOperator.protocolProfile = "openai_chat_completions"
    const settingsRes = await app.inject({
      method: "GET",
      url: "/api/v1/ai/settings",
      headers: { cookie: ownerCookie, "x-workspace-id": workspaceId },
    });
    expect(settingsRes.statusCode).toBe(200);
    expect(
      (settingsRes.json() as { localOperator: { protocolProfile: string | null } })
        .localOperator.protocolProfile,
    ).toBe("openai_chat_completions");

    const localOpts = {
      pool: appPool,
      keyring,
      storage,
      bufferDir,
      localAiOrigin: localOrigin,
      localAiProfile: "openai_chat_completions" as const,
    };

    // 1. Local Ollama assistant tool calling with ZERO cloud auth headers
    localQueue.push(
      fixtures.chat.assistantRound1ToolCall!,
      fixtures.chat.assistantRound2Final!,
    );
    const localAns = await queryAssistant(
      ownerCtx,
      { prompt: "Sprawdź wydatki lokalnie", skillId: "big-purchase", view: "all" },
      localOpts,
    );
    expect(localAns.toolCallsUsed).toEqual(["get_spending_breakdown"]);
    expect(capturedLocalReqs).toHaveLength(2);
    expect(capturedLocalReqs[0]!.url).toBe("/v1/chat/completions");
    expect(capturedLocalReqs[0]!.headers.authorization).toBeUndefined();
    expect(capturedLocalReqs[0]!.headers["x-api-key"]).toBeUndefined();
    expect(capturedLocalReqs[0]!.headers["x-goog-api-key"]).toBeUndefined();

    // 2. Local Ollama image OCR with markdown-fenced JSON & exact BigInt reconciliation
    capturedLocalReqs = [];
    localQueue.push(fixtures.chat.receiptImageOcrExactBigInt!);
    const localOcr = await extract(ownerCtx, receiptImageDocId, localOpts);
    expect(localOcr.minor).toBe(9007199254741001n);
    expect(capturedLocalReqs[0]!.body.tools).toBeUndefined();
    expect(capturedLocalReqs[0]!.headers.authorization).toBeUndefined();

    // 3. Prompt-injection returning tool_calls during OCR -> rejected with 422 AI_EXTRACTION_INVALID!
    localQueue.push(fixtures.chat.promptInjectionToolCallInOcr!);
    await expect(
      extract(ownerCtx, receiptImageDocId, localOpts),
    ).rejects.toMatchObject({ statusCode: 422, code: "AI_EXTRACTION_INVALID" });

    // 4. Local Ollama Bank PDF preview -> 422 AI_CAPABILITY_UNSUPPORTED with 0 local AND 0 cloud calls!
    capturedLocalReqs = [];
    capturedCloudReqs = [];
    await expect(
      extractBankPdfPreview(ownerCtx, bankPdfDocId, localOpts),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "AI_CAPABILITY_UNSUPPORTED",
    });
    expect(capturedLocalReqs).toHaveLength(0);
    expect(capturedCloudReqs).toHaveLength(0);
  });
});
