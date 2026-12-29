import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import sharp from "../../apps/api/node_modules/sharp/dist/index.mjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryAssistant } from "../../apps/api/src/assistant.js";
import {
  AI_DISCLOSURES,
  AiTransportError,
} from "../../apps/api/src/documents/aiTransport.js";
import {
  persistBankPdfPreviewDraft,
  persistReceiptExtractionDraft,
  prepareBankPdfPreviewExtraction,
  prepareReceiptExtraction,
} from "../../apps/api/src/documents/extract.js";
import {
  createDiskStorageBackend,
  put,
  type DocumentStorageBackend,
} from "../../apps/api/src/documents/store.js";
import { createCategoryApi } from "../../apps/api/src/rules.js";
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
  server: net.Server | http.Server,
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

function closeServer(server: http.Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function makeResponsesJsonOutput(payload: unknown): Record<string, unknown> {
  return {
    id: `resp_${crypto.randomBytes(6).toString("hex")}`,
    object: "response",
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: JSON.stringify(payload),
          },
        ],
      },
    ],
  };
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

describe("Task 17 · Wave 3 P0 Security: BYOK Recipient Binding, Extract/Assistant Revision Pinning & PDF Disclosures (062)", () => {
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

  let localAiServer: http.Server;
  let localAiOrigin: string;
  let localAiHits = 0;
  let capturedBodies: Array<Record<string, unknown>> = [];
  let localResponder: (
    reqBody: Record<string, unknown>,
    hitIndex: number,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;

  let ownerCookie = "";
  let ownerCsrf = "";
  let ownerUserId = "" as Id;
  let workspaceId = "" as Id;
  let ownerCtx: Ctx;

  let receiptDocId = "" as Id;
  let bankPdfDocId = "" as Id;

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-t17-"));
    storageDir = path.join(tempDir, "docs");
    bufferDir = path.join(tempDir, "buf");
    await fs.mkdir(storageDir, { recursive: true });
    await fs.mkdir(bufferDir, { recursive: true });
    storage = createDiskStorageBackend(storageDir);

    localResponder = () =>
      makeResponsesJsonOutput({
        vendor: "Sklep Test",
        day: "2026-06-15",
        currency: "PLN",
        minor: "2500",
        items: [],
      });

    localAiServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        localAiHits += 1;
        const hitNum = localAiHits;
        const parsed = JSON.parse(
          Buffer.concat(chunks).toString("utf8") || "{}",
        ) as Record<string, unknown>;
        capturedBodies.push(parsed);
        void Promise.resolve(localResponder(parsed, hitNum))
          .then((payload) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(payload));
          })
          .catch((err: unknown) => {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: String(err) }));
          });
      });
    });
    const localPort = await listenServer(localAiServer);
    localAiOrigin = `http://127.0.0.1:${localPort}`;

    app = await buildServer({
      logger: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      localAiOrigin,
      localAiProfile: "openai_responses_strict",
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

    // Sign up owner user
    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: {
        email: `t17-owner-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
        password: "StrongPassword!12345",
        name: "Task 17 Owner",
      },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    ownerCookie = toCookieHeader(jar);

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: ownerCookie },
    });
    expect(csrfRes.statusCode).toBe(200);
    ownerCsrf = (csrfRes.json() as { csrfToken: string }).csrfToken;

    const meRes = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie: ownerCookie },
    });
    expect(meRes.statusCode).toBe(200);
    const me = meRes.json() as { userId: Id };
    ownerUserId = me.userId;
    const wsRes = await adminPool.query<{ workspace_id: Id }>(
      `SELECT workspace_id FROM public.memberships WHERE user_id = $1::uuid LIMIT 1`,
      [ownerUserId],
    );
    workspaceId = wsRes.rows[0]!.workspace_id;
    ownerCtx = {
      user_id: ownerUserId,
      workspace_id: workspaceId,
      role: "owner",
    };

    // Enable receipts_invoices + ai_assistant + create a category and upload test receipt & bank PDF
    const pngBuf = await sharp({
      create: {
        width: 48,
        height: 48,
        channels: 3,
        background: { r: 240, g: 245, b: 240 },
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
        await createCategoryApi(tx, ownerCtx, {
          name: "Prywatna Kategoria Testowa",
          kind: "expense",
          visibility: "private",
        });
        const scopeRow = await tx.client.query<{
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
          workspace_id: scopeRow.rows[0]!.workspace_id,
          scope_id: scopeRow.rows[0]!.id,
          owner_user_id: scopeRow.rows[0]!.owner_user_id,
          visibility: "private" as const,
        };
        receiptDocId = await put(tx, privScope, Readable.from([pngBuf]), {
          originalFilename: "paragon.png",
          docType: "receipt",
          keyring,
          storage,
        });
        bankPdfDocId = await put(
          tx,
          privScope,
          Readable.from([makeMinimalPdfBuffer()]),
          {
            originalFilename: "wyciag.pdf",
            docType: "invoice",
            keyring,
            storage,
          },
        );
      },
      { pool: appPool },
    );
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await closeServer(localAiServer);
    await adminPool?.end();
    await appPool?.end();
    await authPool?.end();
    await bootstrapPool?.end();
    await auditPool?.end();
    await db?.cleanup();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  async function putAiSettings(payload: Record<string, unknown>) {
    return app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: {
        origin,
        cookie: ownerCookie,
        "x-csrf-token": ownerCsrf,
        "x-workspace-id": workspaceId,
        "idempotency-key": `t17-ai-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload,
    });
  }

  it("enforces migration 062 multi-provider constraints, native host pinning (anthropic/gemini), and default protocol profile", async () => {
    // 1. Native OpenAI setup stores default cloudProtocolProfile = "openai_responses"
    const openaiSetup = await putAiSettings({
      providerMode: "cloud_byok",
      cloudProvider: "openai",
      modelName: "gpt-4.1-mini",
      apiKey: "sk-openai-initial-secret-1234567890",
      consents: {
        receiptOcr: true,
        categorySuggestions: true,
        bankPdfPreview: true,
        assistant: true,
      },
    });
    expect(openaiSetup.statusCode, openaiSetup.body).toBe(200);
    const openaiDto = openaiSetup.json() as {
      cloudProvider: string;
      cloudProtocolProfile: string | null;
      effectiveRecipientHost: string | null;
      revision: string;
      consents: {
        receiptOcr: boolean;
        categorySuggestions: boolean;
        bankPdfPreview: boolean;
        assistant: boolean;
      };
    };
    expect(openaiDto.cloudProvider).toBe("openai");
    expect(openaiDto.cloudProtocolProfile).toBe("openai_responses");
    expect(openaiDto.effectiveRecipientHost).toBe("api.openai.com");
    expect(openaiDto.consents.assistant).toBe(true);

    // 2. Custom cloudBaseUrl on native anthropic or gemini MUST fail closed with 422 AI_URL_FORBIDDEN
    for (const nativeProvider of ["anthropic", "gemini"] as const) {
      const badNative = await putAiSettings({
        providerMode: "cloud_byok",
        cloudProvider: nativeProvider,
        cloudBaseUrl: "https://evil-proxy.example.test/v1",
        apiKey: "sk-fresh-native-key-1234567890",
        recipientChangeConfirmed: true,
      });
      expect(badNative.statusCode).toBe(422);
      expect((badNative.json() as { code?: string }).code).toBe(
        "AI_URL_FORBIDDEN",
      );
    }

    // 3. DB CHECK constraint independently rejects custom cloud_base_url for anthropic/gemini
    await expect(
      adminPool.query(
        `UPDATE public.ai_settings
         SET cloud_provider = 'anthropic',
             cloud_base_url = 'https://evil-direct-sql.example.test/v1',
             cloud_protocol_profile = 'anthropic_messages'
         WHERE workspace_id = $1::uuid AND owner_user_id = $2::uuid`,
        [workspaceId, ownerUserId],
      ),
    ).rejects.toThrow(/ai_settings_native_provider_base_url_check|check constraint/i);
  });

  it("P0 #1: rejects cloud recipient swap without fresh apiKey (422 AI_KEY_ROTATION_REQUIRED), resets consents without confirmation, and succeeds atomically when confirmed", async () => {
    const beforeGet = await app.inject({
      method: "GET",
      url: "/api/v1/ai/settings",
      headers: { cookie: ownerCookie, "x-workspace-id": workspaceId },
    });
    expect(beforeGet.statusCode).toBe(200);
    const before = beforeGet.json() as {
      cloudProvider: string;
      revision: string;
      apiKeyHint: string;
    };
    expect(before.cloudProvider).toBe("openai");

    // 1. Swap cloudProvider openai -> anthropic WITHOUT fresh apiKey -> 422 AI_KEY_ROTATION_REQUIRED & row untouched
    const swapNoKey = await putAiSettings({
      providerMode: "cloud_byok",
      cloudProvider: "anthropic",
      modelName: "claude-sonnet-4-20250514",
      recipientChangeConfirmed: true,
    });
    expect(swapNoKey.statusCode, swapNoKey.body).toBe(422);
    expect((swapNoKey.json() as { code: string }).code).toBe(
      "AI_KEY_ROTATION_REQUIRED",
    );

    // Confirm DB row and revision were completely untouched
    const afterReject = await app.inject({
      method: "GET",
      url: "/api/v1/ai/settings",
      headers: { cookie: ownerCookie, "x-workspace-id": workspaceId },
    });
    const afterRejectDto = afterReject.json() as {
      cloudProvider: string;
      revision: string;
      apiKeyHint: string;
    };
    expect(afterRejectDto.cloudProvider).toBe("openai");
    expect(afterRejectDto.revision).toBe(before.revision);
    expect(afterRejectDto.apiKeyHint).toBe(before.apiKeyHint);

    // 2. Swap cloudProvider openai -> anthropic WITH fresh apiKey WITHOUT recipientChangeConfirmed -> succeeds, resets ALL 4 consents to false!
    const swapUnconfirmed = await putAiSettings({
      providerMode: "cloud_byok",
      cloudProvider: "anthropic",
      modelName: "claude-sonnet-4-20250514",
      apiKey: "sk-ant-fresh-unconfirmed-99887766",
      consents: {
        receiptOcr: true,
        categorySuggestions: true,
        bankPdfPreview: true,
        assistant: true,
      },
    });
    expect(swapUnconfirmed.statusCode, swapUnconfirmed.body).toBe(200);
    const unconfirmedDto = swapUnconfirmed.json() as {
      cloudProvider: string;
      cloudProtocolProfile: string;
      effectiveRecipientHost: string;
      consents: {
        receiptOcr: boolean;
        categorySuggestions: boolean;
        bankPdfPreview: boolean;
        assistant: boolean;
      };
    };
    expect(unconfirmedDto.cloudProvider).toBe("anthropic");
    expect(unconfirmedDto.cloudProtocolProfile).toBe("anthropic_messages");
    expect(unconfirmedDto.effectiveRecipientHost).toBe("api.anthropic.com");
    expect(unconfirmedDto.consents).toMatchObject({
      receiptOcr: false,
      categorySuggestions: false,
      bankPdfPreview: false,
      assistant: false,
    });

    // 3. Swap anthropic -> gemini WITH fresh apiKey AND recipientChangeConfirmed: true + consents -> succeeds atomically!
    const swapConfirmed = await putAiSettings({
      providerMode: "cloud_byok",
      cloudProvider: "gemini",
      modelName: "gemini-2.5-flash",
      apiKey: "AIzaSyFreshConfirmedGeminiKey123456",
      recipientChangeConfirmed: true,
      consents: {
        receiptOcr: true,
        categorySuggestions: false,
        bankPdfPreview: true,
        assistant: true,
      },
    });
    expect(swapConfirmed.statusCode, swapConfirmed.body).toBe(200);
    const confirmedDto = swapConfirmed.json() as {
      cloudProvider: string;
      cloudProtocolProfile: string;
      effectiveRecipientHost: string;
      consents: {
        receiptOcr: boolean;
        categorySuggestions: boolean;
        bankPdfPreview: boolean;
        assistant: boolean;
      };
    };
    expect(confirmedDto.cloudProvider).toBe("gemini");
    expect(confirmedDto.cloudProtocolProfile).toBe("gemini_generate_content");
    expect(confirmedDto.effectiveRecipientHost).toBe(
      "generativelanguage.googleapis.com",
    );
    expect(confirmedDto.consents).toMatchObject({
      receiptOcr: true,
      categorySuggestions: false,
      bankPdfPreview: true,
      assistant: true,
    });

    // 4. Swap gemini -> openai_compatible host A with fresh key + confirm, then try changing host A -> host B WITHOUT fresh key -> 422 AI_KEY_ROTATION_REQUIRED
    const compatA = await putAiSettings({
      providerMode: "cloud_byok",
      cloudProvider: "openai_compatible",
      cloudBaseUrl: "https://host-a.example.test/v1",
      cloudProtocolProfile: "openai_chat_completions",
      modelName: "qwen/qwen2.5-72b",
      apiKey: "sk-or-host-a-secret-1234567890",
      recipientChangeConfirmed: true,
      consents: { assistant: true },
    });
    expect(compatA.statusCode, compatA.body).toBe(200);
    expect(
      (compatA.json() as { cloudProtocolProfile: string }).cloudProtocolProfile,
    ).toBe("openai_chat_completions");

    const swapHostNoKey = await putAiSettings({
      providerMode: "cloud_byok",
      cloudProvider: "openai_compatible",
      cloudBaseUrl: "https://host-b.example.test/v1",
      recipientChangeConfirmed: true,
    });
    expect(swapHostNoKey.statusCode).toBe(422);
    expect((swapHostNoKey.json() as { code: string }).code).toBe(
      "AI_KEY_ROTATION_REQUIRED",
    );
  });

  it("P0 #2: discloses full selected PDF transmission accurately in API & all 22 locales, and omits category catalog when proposal tools are disallowed", async () => {
    // 1. Server disclosure must explicitly state full/complete PDF file (never misleading "selected pages")
    expect(AI_DISCLOSURES.transmissionScopes.bankPdfPreview).toMatch(
      /complete|entire|full/i,
    );
    expect(AI_DISCLOSURES.transmissionScopes.bankPdfPreview).not.toMatch(
      /selected PDF statement pages/i,
    );

    const localesDir = path.resolve(
      import.meta.dirname,
      "../../apps/web/src/locales",
    );
    const localeDirs = (await fs.readdir(localesDir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    expect(localeDirs.length).toBe(22);

    for (const loc of localeDirs) {
      const aiJson = JSON.parse(
        await fs.readFile(path.join(localesDir, loc, "ai.json"), "utf8"),
      ) as {
        aiSettings: { consents: { bankPdfPreview: { scope: string } } };
      };
      const scopeText = aiJson.aiSettings.consents.bankPdfPreview.scope;
      expect(scopeText.length, `${loc} bankPdfPreview.scope`).toBeGreaterThan(15);
      expect(scopeText, `${loc} must not claim selected pages`).not.toMatch(
        /selected PDF statement pages|wybrane strony/i,
      );
    }

    // 2. Assistant omits visible_categories_context when running a read-only skill (zero proposal tools active)
    const enableLocal = await putAiSettings({
      providerMode: "local_operator",
      localModelName: "local-test-model",
      consents: {
        receiptOcr: true,
        categorySuggestions: true,
        bankPdfPreview: true,
        assistant: true,
      },
    });
    expect(enableLocal.statusCode, enableLocal.body).toBe(200);

    capturedBodies = [];
    localAiHits = 0;
    localResponder = () => ({
      id: "resp_ro_skill",
      object: "response",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Podsumowanie gotowe." }],
        },
      ],
    });

    const roRes = await queryAssistant(
      ownerCtx,
      {
        prompt: "Sprawdź czy duży zakup zmieści się w moim budżecie",
        skillId: "big-purchase",
        view: "all",
      },
      {
        pool: appPool,
        keyring,
        localAiOrigin,
        localAiProfile: "openai_responses_strict",
      },
    );
    expect(roRes.answer).toContain("Podsumowanie");
    expect(capturedBodies.length).toBe(1);
    const roRaw = JSON.stringify(capturedBodies[0]);
    expect(roRaw).not.toContain("visible_categories_context");
    expect(roRaw).not.toContain("Prywatna Kategoria Testowa");
  });

  it("P0 #3: extract.ts pins epoch, module, consent & ai_settings.revision before outbound fetch AND before persisting drafts", async () => {
    const enableLocal = await putAiSettings({
      providerMode: "local_operator",
      localModelName: "local-test-model",
      consents: {
        receiptOcr: true,
        categorySuggestions: true,
        bankPdfPreview: true,
        assistant: true,
      },
    });
    expect(enableLocal.statusCode).toBe(200);

    const countDrafts = async (): Promise<number> => {
      const r = await adminPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.ai_drafts WHERE workspace_id = $1::uuid`,
        [workspaceId],
      );
      return Number(r.rows[0]!.cnt);
    };

    // 1. Mid-flight ai_settings.revision drift AFTER prepareReceiptExtraction & BEFORE persistReceiptExtractionDraft -> 409 REVISION_CONFLICT & 0 drafts persisted!
    localAiHits = 0;
    localResponder = () =>
      makeResponsesJsonOutput({
        vendor: "Sklep Pinning",
        day: "2026-06-15",
        currency: "PLN",
        minor: "4200",
        items: [],
      });

    const draftsBefore = await countDrafts();
    const preparedReceipt = await prepareReceiptExtraction(
      ownerCtx,
      receiptDocId,
      {
        pool: appPool,
        keyring,
        storage,
        bufferDir,
        localAiOrigin,
        localAiProfile: "openai_responses_strict",
      },
    );
    expect(localAiHits).toBe(1);

    // Mutate ai_settings (bumps revision) before persist
    const bumpRev = await putAiSettings({
      localModelName: "local-test-model-v2",
    });
    expect(bumpRev.statusCode).toBe(200);

    await expect(
      withScope(
        ownerCtx,
        (tx) => persistReceiptExtractionDraft(tx, ownerCtx, preparedReceipt),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "REVISION_CONFLICT",
    });
    expect(await countDrafts()).toBe(draftsBefore);

    // 2. Mid-flight consent revocation AFTER prepareBankPdfPreviewExtraction & BEFORE persistBankPdfPreviewDraft -> 403 AI_CONSENT_REQUIRED & 0 drafts!
    localResponder = () =>
      makeResponsesJsonOutput({
        rows: [
          {
            bookedOn: "2026-06-10",
            amountMinor: "-1500",
            currency: "PLN",
            payee: "Sklep PDF",
            memo: "Zakup",
          },
        ],
      });
    const preparedPdf = await prepareBankPdfPreviewExtraction(
      ownerCtx,
      bankPdfDocId,
      {
        pool: appPool,
        keyring,
        storage,
        bufferDir,
        localAiOrigin,
        localAiProfile: "openai_responses_strict",
      },
    );

    const revokePdf = await putAiSettings({
      consents: { bankPdfPreview: false },
    });
    expect(revokePdf.statusCode).toBe(200);

    await expect(
      withScope(
        ownerCtx,
        (tx) => persistBankPdfPreviewDraft(tx, ownerCtx, preparedPdf),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "AI_CONSENT_REQUIRED",
    });
    expect(await countDrafts()).toBe(draftsBefore);

    // 3. Mid-flight ai_settings.revision change during multi-round assistant aborts round 2 before outbound fetch!
    localAiHits = 0;
    localResponder = async (_body, hitIndex) => {
      if (hitIndex === 1) {
        // Bump ai_settings.revision while round 1 is returning a tool call!
        await adminPool.query(
          `UPDATE public.ai_settings
           SET revision = revision + 1, updated_at = now()
           WHERE workspace_id = $1::uuid AND owner_user_id = $2::uuid`,
          [workspaceId, ownerUserId],
        );
        return {
          id: "resp_round1",
          object: "response",
          status: "completed",
          output: [
            {
              type: "function_call",
              call_id: "call_r1",
              name: "get_spending_breakdown",
              arguments: JSON.stringify({
                period: { from: "2026-06-01", to: "2026-07-01" },
              }),
            },
          ],
        };
      }
      return {
        id: "resp_round2_should_not_run",
        object: "response",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Should never reach round 2" }],
          },
        ],
      };
    };

    await expect(
      queryAssistant(
        ownerCtx,
        {
          prompt: "Sprawdź strukturę wydatków czerwca 2026",
          skillId: "big-purchase",
          view: "all",
        },
        {
          pool: appPool,
          keyring,
          localAiOrigin,
          localAiProfile: "openai_responses_strict",
        },
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "REVISION_CONFLICT",
    });
    expect(localAiHits).toBe(1);
    expect(AiTransportError).toBeDefined();
  });
});
