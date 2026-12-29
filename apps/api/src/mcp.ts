import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import {
  API_PREFIX,
  ApiErrorSchema,
  McpJsonRpcRequestSchema,
  McpJsonRpcResponseSchema,
} from "@tresorium/contracts";
import {
  AI_TOOL_DEFINITIONS,
  assertNoForbiddenCardKeys,
  assertSafeAiToolArgsPayload,
  type Ctx,
  DomainError,
  enabled,
  ForbiddenError,
  type Id,
  isReadonlyAiToolName,
  READONLY_AI_TOOL_NAMES,
  type ReadonlyAiToolName,
  type Scope,
} from "@tresorium/core";
import { type ScopeDb, withScope } from "@tresorium/db";
import type { FixOptions } from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  assertReadFinancePatActive,
  authorizePat,
} from "./access.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { executeReadonlyAiTool } from "./assistant.js";
import { availableReportTools } from "./reportTools.js";
import { registerV1CustomRouteMetadata } from "./routes.js";
import {
  readActiveMembershipEpoch,
  rejectForeignScopeOverride,
} from "./visibility.js";

export interface RegisterMcpRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
}

interface McpAuditContext {
  readonly ctx: Ctx;
  readonly patId: Id;
  readonly scope: Scope | null;
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly logger: FastifyRequest["log"];
}

interface ParsedRpcRequestInfo {
  readonly method?: string;
  readonly toolName?: string;
  readonly view?: string;
}

const ALLOWED_MCP_AUDIT_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "notifications/initialized",
  "notifications/cancelled",
  "ping",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "prompts/list",
  "mcp.get",
  "mcp.delete",
  "mcp.gate",
  "mcp.batch",
  "mcp.blocked_probe",
  "mcp.request",
  "mcp.unknown_method",
]);

const ALLOWED_MCP_AUDIT_VIEWS: ReadonlySet<string> = new Set([
  "mine",
  "ours",
  "all",
]);

function sanitizeMcpAuditMethod(raw: string | undefined): string {
  if (!raw) return "mcp.unknown_method";
  return ALLOWED_MCP_AUDIT_METHODS.has(raw) ? raw : "mcp.unknown_method";
}

function sanitizeMcpAuditToolName(
  raw: string | undefined,
): string | undefined {
  if (raw === undefined) return undefined;
  return isReadonlyAiToolName(raw) ? raw : "unknown_tool";
}

function sanitizeMcpAuditView(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return ALLOWED_MCP_AUDIT_VIEWS.has(raw) ? raw : "invalid_view";
}

async function emitMcpAudit(
  auditCtx: McpAuditContext,
  details: {
    readonly method: string;
    readonly toolName?: string;
    readonly view?: string;
    readonly outcome: AuditResult;
  },
): Promise<void> {
  const safeMethod = sanitizeMcpAuditMethod(details.method);
  const safeToolName = sanitizeMcpAuditToolName(details.toolName);
  const safeView = sanitizeMcpAuditView(details.view);
  // Structured server log — strictly NEVER logs raw PAT tokens or unvalidated client strings
  auditCtx.logger.info(
    {
      event: "mcp.call",
      method: safeMethod,
      ...(safeToolName ? { toolName: safeToolName } : {}),
      ...(safeView ? { view: safeView } : {}),
      patId: auditCtx.patId,
      outcome: details.outcome,
    },
    "MCP read-only endpoint invocation",
  );

  if (!auditCtx.auditDb && !auditCtx.auditEnabled) return;
  try {
    await audit(
      {
        actor: auditCtx.ctx.user_id,
        action: AUDIT_ACTIONS.MCP_TOOL_CALL,
        result: details.outcome,
        ip: auditCtx.ip,
        userAgent: auditCtx.userAgent,
        at: new Date().toISOString(),
        scope: auditCtx.scope,
      },
      auditCtx.auditDb ? { db: auditCtx.auditDb } : {},
    );
  } catch (err) {
    auditCtx.logger.error(
      { err, method: safeMethod, patId: auditCtx.patId },
      "Failed to write MCP audit event",
    );
  }
}

/**
 * Builds a fresh stateless per-request `McpServer` bound strictly to the
 * authenticated PAT's `Ctx`. Registers ONLY Tresorium's deterministic
 * read-only tools — ZERO mutating tools, ZERO proposal tools, ZERO secret/key
 * or raw storage export surfaces.
 */
export function createReadonlyMcpServer(params: {
  readonly pool?: ScopeDb;
  readonly ctx: Ctx;
  readonly expectedEpoch?: bigint;
  readonly availableTools?: readonly ReadonlyAiToolName[];
  readonly verifyPatActive?: () => Promise<void>;
  readonly verifyFinalAuthorization?: () => Promise<void>;
  readonly fxOptions?: FixOptions;
  readonly auditCtx: McpAuditContext;
  readonly onToolAudited?: () => void;
}): McpServer {
  const server = new McpServer(
    {
      name: "tresorium-mcp",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  const toolNames = params.availableTools ?? READONLY_AI_TOOL_NAMES;

  for (const toolName of toolNames) {
    if (!isReadonlyAiToolName(toolName)) continue;
    const def = AI_TOOL_DEFINITIONS[toolName];
    server.registerTool(
      toolName,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.schema,
        annotations: {
          title: def.title,
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (rawArgs: unknown) => {
        const viewLabel =
          rawArgs &&
          typeof rawArgs === "object" &&
          "view" in rawArgs &&
          typeof (rawArgs as { view?: unknown }).view === "string"
            ? (rawArgs as { view: string }).view
            : "all";
        try {
          if (params.verifyPatActive) {
            await params.verifyPatActive();
          }
          const result = await executeReadonlyAiTool(
            params.pool,
            params.ctx,
            toolName as ReadonlyAiToolName,
            rawArgs,
            params.fxOptions,
            {
              ...(params.expectedEpoch !== undefined
                ? { expectedEpoch: params.expectedEpoch }
                : {}),
              requireAiAssistantModule: true,
            },
          );
          // Revalidate PAT active status, pinned membership epoch, and ai_assistant
          // module immediately BEFORE auditing success or releasing financial results.
          if (params.verifyFinalAuthorization) {
            await params.verifyFinalAuthorization();
          } else {
            if (params.verifyPatActive) {
              await params.verifyPatActive();
            }
            await withScope(
              params.ctx,
              async (tx) => {
                if (params.expectedEpoch !== undefined) {
                  const liveEpoch = await readActiveMembershipEpoch(tx);
                  if (liveEpoch !== params.expectedEpoch) {
                    throw new ForbiddenError(
                      "Workspace membership epoch has changed",
                      { code: "MEMBERSHIP_EPOCH_CHANGED" },
                    );
                  }
                }
                if (!(await enabled(tx, "ai_assistant"))) {
                  throw new ForbiddenError(
                    "Module 'ai_assistant' is disabled for this workspace",
                    { code: "MODULE_DISABLED" },
                  );
                }
              },
              {
                ...(params.pool ? { pool: params.pool } : {}),
                ...(params.expectedEpoch !== undefined
                  ? { expectedEpoch: params.expectedEpoch }
                  : {}),
              },
            );
          }
          params.onToolAudited?.();
          await emitMcpAudit(params.auditCtx, {
            method: "tools/call",
            toolName,
            view: viewLabel,
            outcome: "success",
          });
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(result),
              },
            ],
          };
        } catch (err) {
          const domainErr = err instanceof DomainError ? err : null;
          const outcome: AuditResult =
            domainErr &&
            (domainErr.statusCode === 401 || domainErr.statusCode === 403)
              ? "denied"
              : "error";
          params.onToolAudited?.();
          await emitMcpAudit(params.auditCtx, {
            method: "tools/call",
            toolName,
            view: viewLabel,
            outcome,
          });
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: domainErr?.code ?? "MCP_TOOL_ERROR",
                  message:
                    domainErr?.message ??
                    "Read-only tool execution failed under active workspace scope",
                }),
              },
            ],
          };
        }
      },
    );
  }

  return server;
}

function buildWebStandardRequest(request: FastifyRequest): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    const lower = key.toLowerCase();
    // Defense-in-depth: never forward raw credentials/cookies or untrusted Host into MCP transport
    if (lower === "authorization" || lower === "cookie" || lower === "host") {
      continue;
    }
    if (typeof value === "string") {
      headers.set(lower, value);
    } else if (Array.isArray(value) && value.length > 0) {
      headers.set(lower, value.join(", "));
    }
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  // Fixed synthetic origin: never interpolate untrusted request.headers.host into new Request()
  const safePath = request.url.startsWith("/")
    ? request.url
    : `/${request.url}`;
  const url = `http://localhost${safePath}`;
  return new Request(url, {
    method: "POST",
    headers,
  });
}

function extractSingleRpcInfo(body: unknown): ParsedRpcRequestInfo {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {};
  }
  const rec = body as Record<string, unknown>;
  const method = typeof rec.method === "string" ? rec.method : undefined;
  const params =
    rec.params && typeof rec.params === "object" && !Array.isArray(rec.params)
      ? (rec.params as Record<string, unknown>)
      : undefined;
  const toolName = typeof params?.name === "string" ? params.name : undefined;
  const args =
    params?.arguments &&
    typeof params.arguments === "object" &&
    !Array.isArray(params.arguments)
      ? (params.arguments as Record<string, unknown>)
      : undefined;
  const view = typeof args?.view === "string" ? args.view : undefined;
  return {
    ...(method ? { method } : {}),
    ...(toolName ? { toolName } : {}),
    ...(view ? { view } : {}),
  };
}

function classifyPostTransportOutcome(
  httpStatus: number,
  bodyText: string,
  reqInfo: ParsedRpcRequestInfo,
  availableTools?: ReadonlySet<string>,
): AuditResult {
  if (httpStatus === 401 || httpStatus === 403) {
    return "denied";
  }
  if (httpStatus >= 400) {
    return "error";
  }

  let parsedBody: Record<string, unknown> | null = null;
  if (bodyText.trim().length > 0) {
    try {
      const candidate: unknown = JSON.parse(bodyText);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsedBody = candidate as Record<string, unknown>;
      }
    } catch {
      parsedBody = null;
    }
  }

  const isDisallowedToolCall =
    reqInfo.method === "tools/call" &&
    (!reqInfo.toolName ||
      !isReadonlyAiToolName(reqInfo.toolName) ||
      (availableTools !== undefined && !availableTools.has(reqInfo.toolName)));

  if (parsedBody && parsedBody.error && typeof parsedBody.error === "object") {
    const rpcErr = parsedBody.error as { code?: unknown };
    if (isDisallowedToolCall) {
      return "denied";
    }
    if (rpcErr.code === -32601) {
      return "denied";
    }
    return "error";
  }

  if (
    parsedBody &&
    parsedBody.result &&
    typeof parsedBody.result === "object" &&
    (parsedBody.result as { isError?: unknown }).isError === true
  ) {
    if (isDisallowedToolCall) {
      return "denied";
    }
    return "error";
  }

  return "success";
}

async function resolveMcpPreCheck(
  ctx: Ctx,
  scopePool: ScopeDb | undefined,
  expectedEpoch: bigint,
): Promise<{
  readonly scope: Scope | null;
  readonly moduleIsEnabled: boolean;
  readonly availableTools: ReadonlyAiToolName[];
}> {
  return withScope(
    ctx,
    async (tx) => {
      const liveEpoch = await readActiveMembershipEpoch(tx);
      if (liveEpoch !== expectedEpoch) {
        throw new ForbiddenError("Workspace membership epoch has changed", {
          code: "MEMBERSHIP_EPOCH_CHANGED",
        });
      }
      const scopeRes = await tx.client.query<{
        id: string;
        workspace_id: string;
        owner_user_id: string;
        visibility: "private";
      }>(
        `SELECT id, workspace_id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND owner_user_id = app_rls.ctx_user_id()
           AND visibility = 'private'
         LIMIT 1`,
      );
      const privRow = scopeRes.rows[0];
      const scope: Scope | null = privRow
        ? {
            workspace_id: privRow.workspace_id,
            scope_id: privRow.id,
            owner_user_id: privRow.owner_user_id,
            visibility: "private",
          }
        : null;
      const moduleIsEnabled = await enabled(tx, "ai_assistant");
      // Strictly independent of 019 public.ai_settings opt-in consents:
      // MCP access is gated solely by scoped PAT (read:finance), ai_assistant module,
      // live membership epoch, RLS, and workspace-available read-only tools.
      const availableTools = moduleIsEnabled
        ? await availableReportTools(tx, ctx)
        : [];
      return { scope, moduleIsEnabled, availableTools };
    },
    {
      ...(scopePool ? { pool: scopePool } : {}),
      expectedEpoch,
    },
  );
}

export function registerMcpRoutes(
  app: FastifyInstance,
  options: RegisterMcpRoutesOptions = {},
): void {
  const fullPath = `${API_PREFIX}/mcp`;
  const postSummary =
    "Built-in strictly read-only MCP Streamable HTTP endpoint authenticated exclusively by scoped PAT (read:finance) with per-call audit trail";
  const getSummary =
    "Method Not Allowed — Tresorium MCP is stateless Streamable HTTP over POST /api/v1/mcp (no SSE GET stream)";
  const deleteSummary =
    "Method Not Allowed — Tresorium MCP is stateless per-request Streamable HTTP with no server-side sessions to terminate";

  // Register GET & DELETE /api/v1/mcp -> 405 Method Not Allowed with Allow: POST (MCP Streamable HTTP stateless spec)
  for (const spec of [
    { method: "GET" as const, summary: getSummary },
    { method: "DELETE" as const, summary: deleteSummary },
  ]) {
    registerV1CustomRouteMetadata(app, {
      method: spec.method,
      path: "/mcp",
      fullPath,
      scope: "read:finance",
      authMode: "pat_only",
      moduleKey: "ai_assistant",
      idempotent: false,
      responseSchema: ApiErrorSchema,
      summary: spec.summary,
      tags: ["ai"],
    });

    app.route({
      method: spec.method,
      url: fullPath,
      config: {
        v1OpenApi: {
          method: spec.method,
          fullPath,
          scope: "read:finance",
          authMode: "pat_only",
          moduleKey: "ai_assistant",
          idempotent: false,
          responseSchema: ApiErrorSchema,
          summary: spec.summary,
          tags: ["ai"],
        },
      },
      handler: async (request, reply) => {
        reply.header("x-request-id", request.id);
        const { ctx, patId, epoch } = await authorizePat(
          request,
          "read:finance",
        );
        const rawUa = request.headers["user-agent"];
        const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa;
        const preCheck = await resolveMcpPreCheck(
          ctx,
          options.scopePool,
          epoch,
        );
        const auditCtx: McpAuditContext = {
          ctx,
          patId,
          scope: preCheck.scope,
          ip: sanitizeAuditIp(request.ip),
          userAgent: sanitizeAuditUserAgent(ua),
          auditDb: options.auditDb,
          auditEnabled: options.auditEnabled,
          logger: request.log,
        };
        await emitMcpAudit(auditCtx, {
          method: `mcp.${spec.method.toLowerCase()}`,
          outcome: "denied",
        });
        reply.header("allow", "POST");
        reply.header("cache-control", "no-store");
        return reply.code(405).send({
          code: "METHOD_NOT_ALLOWED",
          requestId: request.id,
        });
      },
    });
  }

  registerV1CustomRouteMetadata(app, {
    method: "POST",
    path: "/mcp",
    fullPath,
    scope: "read:finance",
    authMode: "pat_only",
    moduleKey: "ai_assistant",
    idempotent: false,
    bodySchema: McpJsonRpcRequestSchema,
    responseSchema: McpJsonRpcResponseSchema,
    summary: postSummary,
    tags: ["ai"],
  });

  app.route({
    method: "POST",
    url: fullPath,
    config: {
      v1OpenApi: {
        method: "POST",
        fullPath,
        scope: "read:finance",
        authMode: "pat_only",
        moduleKey: "ai_assistant",
        idempotent: false,
        bodySchema: McpJsonRpcRequestSchema,
        responseSchema: McpJsonRpcResponseSchema,
        summary: postSummary,
        tags: ["ai"],
      },
    },
    handler: async (request, reply) => {
      reply.header("x-request-id", request.id);

      // 1. STRICT PAT-Only Auth (`read:finance`) BEFORE module check!
      const { ctx, patId, epoch } = await authorizePat(request, "read:finance");

      const rawUa = request.headers["user-agent"];
      const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa;
      const ip = sanitizeAuditIp(request.ip);
      const userAgent = sanitizeAuditUserAgent(ua);

      // 2. Enforce pinned live active membership epoch & resolve private scope + module gate BEFORE probes so ALL outcomes are audited!
      const preCheck = await resolveMcpPreCheck(ctx, options.scopePool, epoch);
      const auditCtx: McpAuditContext = {
        ctx,
        patId,
        scope: preCheck.scope,
        ip,
        userAgent,
        auditDb: options.auditDb,
        auditEnabled: options.auditEnabled,
        logger: request.log,
      };

      if (!preCheck.moduleIsEnabled) {
        await emitMcpAudit(auditCtx, {
          method: "mcp.gate",
          outcome: "denied",
        });
        throw new ForbiddenError(
          "Module 'ai_assistant' is disabled for this workspace",
          { code: "MODULE_DISABLED" },
        );
      }

      // 3. Reject JSON-RPC batch arrays (MCP 2025-06-18 stateless & prevents DB fan-out amplification)
      if (Array.isArray(request.body)) {
        await emitMcpAudit(auditCtx, {
          method: "mcp.batch",
          outcome: "denied",
        });
        reply.header("cache-control", "no-store");
        return reply.code(400).send({
          code: "MCP_BATCH_NOT_SUPPORTED",
          requestId: request.id,
        });
      }

      const reqInfo = extractSingleRpcInfo(request.body);

      // 4. Reject any forbidden card-secret keys, code/URL/instruction keys, or direct scopeId/ownerUserId overrides (audited!)
      try {
        rejectForeignScopeOverride(request.query);
        rejectForeignScopeOverride(request.body);
        assertNoForbiddenCardKeys(request.query);
        assertNoForbiddenCardKeys(request.body);
        if (
          request.body &&
          typeof request.body === "object" &&
          "params" in request.body &&
          (request.body as { params?: unknown }).params &&
          typeof (request.body as { params?: unknown }).params === "object" &&
          "arguments" in
            ((request.body as { params: Record<string, unknown> }).params)
        ) {
          assertSafeAiToolArgsPayload(
            (request.body as { params: { arguments?: unknown } }).params
              .arguments,
          );
        }
      } catch (err) {
        await emitMcpAudit(auditCtx, {
          method: reqInfo.method ?? "mcp.blocked_probe",
          ...(reqInfo.toolName ? { toolName: reqInfo.toolName } : {}),
          ...(reqInfo.view ? { view: reqInfo.view } : {}),
          outcome: "denied",
        });
        throw err;
      }

      // 5. Fresh stateless per-request McpServer + WebStandardStreamableHTTPServerTransport
      let toolCallbackAudited = false;
      const availableToolSet = new Set<string>(preCheck.availableTools);
      const server = createReadonlyMcpServer({
        pool: options.scopePool,
        ctx,
        expectedEpoch: epoch,
        availableTools: preCheck.availableTools,
        verifyPatActive: () =>
          assertReadFinancePatActive(request.server, {
            patId,
            workspaceId: ctx.workspace_id,
            userId: ctx.user_id,
          }),
        verifyFinalAuthorization: async () => {
          await assertReadFinancePatActive(request.server, {
            patId,
            workspaceId: ctx.workspace_id,
            userId: ctx.user_id,
          });
          await withScope(
            ctx,
            async (tx) => {
              const liveEpoch = await readActiveMembershipEpoch(tx);
              if (liveEpoch !== epoch) {
                throw new ForbiddenError(
                  "Workspace membership epoch has changed",
                  { code: "MEMBERSHIP_EPOCH_CHANGED" },
                );
              }
              if (!(await enabled(tx, "ai_assistant"))) {
                throw new ForbiddenError(
                  "Module 'ai_assistant' is disabled for this workspace",
                  { code: "MODULE_DISABLED" },
                );
              }
            },
            {
              ...(options.scopePool ? { pool: options.scopePool } : {}),
              expectedEpoch: epoch,
            },
          );
        },
        fxOptions: options.fxOptions,
        auditCtx,
        onToolAudited: () => {
          toolCallbackAudited = true;
        },
      });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      try {
        await server.connect(transport);
        const webReq = buildWebStandardRequest(request);
        const webRes = await transport.handleRequest(webReq, {
          parsedBody: request.body,
        });
        const bodyText = await webRes.text();

        // 6. Truthfully audit EVERY MCP call AFTER transport execution if not already audited by a tool callback
        if (!toolCallbackAudited) {
          const outcome = classifyPostTransportOutcome(
            webRes.status,
            bodyText,
            reqInfo,
            availableToolSet,
          );
          await emitMcpAudit(auditCtx, {
            method: reqInfo.method ?? "mcp.request",
            ...(reqInfo.toolName ? { toolName: reqInfo.toolName } : {}),
            ...(reqInfo.view ? { view: reqInfo.view } : {}),
            outcome,
          });
        }

        reply.code(webRes.status);
        webRes.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (
            lower !== "content-length" &&
            lower !== "transfer-encoding" &&
            lower !== "cache-control"
          ) {
            reply.header(key, value);
          }
        });
        reply.header("cache-control", "no-store");
        return reply.send(bodyText);
      } finally {
        await transport.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }
    },
  });
}
