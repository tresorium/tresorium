import { INBOX_PAT_SCOPE, isValidInboxSource } from "@tresorium/contracts";
import {
  type Ctx,
  enabled,
  ForbiddenError,
  type Id,
} from "@tresorium/core";
import { withScope } from "@tresorium/db";
import type { FastifyRequest } from "fastify";
import { authorizePat, type PatScope } from "./access.js";
import {
  AUDIT_ACTIONS,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { getV1RuntimeContext } from "./routes.js";

const REQUIRED_INBOX_SCOPE: PatScope = INBOX_PAT_SCOPE;

export interface InboxAuth {
  readonly ctx: Ctx;
  readonly patId: Id;
  readonly source: string;
  readonly epoch: bigint;
}

function getHeaderSingle(
  value: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

async function safeAuditInboxDenied(
  request: FastifyRequest,
  actorUserId: Id | null,
): Promise<void> {
  const domainCtx = getV1RuntimeContext(request.server);
  if (!domainCtx.auditDb && !domainCtx.auditEnabled) return;
  try {
    await audit(
      {
        actor: actorUserId,
        action: AUDIT_ACTIONS.AUTH_INBOX_PAT_DENIED,
        result: "denied",
        ip: sanitizeAuditIp(request.ip),
        userAgent: sanitizeAuditUserAgent(
          getHeaderSingle(request.headers["user-agent"]),
        ),
        at: new Date().toISOString(),
      },
      domainCtx.auditDb ? { db: domainCtx.auditDb } : {},
    );
  } catch (err) {
    request.log.error(
      { err, action: AUDIT_ACTIONS.AUTH_INBOX_PAT_DENIED },
      "Failed to write inbox PAT denial audit event",
    );
  }
}

/**
 * Authenticates and authorizes an incoming private inbox webhook request strictly
 * via an isolated `write:inbox` Personal Access Token (zero session fallback, zero
 * access to auth pools/runtimes).
 *
 * Always verifies — including on idempotent replays — token status (revoked/expired),
 * sole `write:inbox` scope & valid `inbox_source`, optional request source binding,
 * live active role (`owner` or `member`, never `viewer`), live membership `epoch`,
 * and that the optional `inbox` module is currently enabled for the workspace.
 */
export async function authorizeInbox(
  request: FastifyRequest,
): Promise<InboxAuth> {
  // 1. Strict PAT-only verification (hash, revocation, expiry, workspace binding, live membership & epoch, write:inbox scope & role)
  const pat = await authorizePat(request, REQUIRED_INBOX_SCOPE);

  // 2. Defense-in-depth inbox PAT isolation check
  if (
    pat.patScopes.length !== 1 ||
    pat.patScopes[0] !== REQUIRED_INBOX_SCOPE ||
    !isValidInboxSource(pat.inboxSource) ||
    (pat.ctx.role !== "owner" && pat.ctx.role !== "member") ||
    pat.epoch < 1n
  ) {
    await safeAuditInboxDenied(request, pat.ctx.user_id);
    throw new ForbiddenError(
      "Personal access token is not bound to an isolated inbox source",
      { code: "INVALID_INBOX_PAT" },
    );
  }

  // 3. Enforce source binding when caller provides an explicit source header or non-empty body.source
  const headerSource = getHeaderSingle(request.headers["x-inbox-source"])?.trim();
  if (headerSource !== undefined && headerSource.length > 0 && headerSource !== pat.inboxSource) {
    await safeAuditInboxDenied(request, pat.ctx.user_id);
    throw new ForbiddenError(
      "Inbox token source does not match request source",
      { code: "INBOX_SOURCE_MISMATCH" },
    );
  }

  if (
    request.body &&
    typeof request.body === "object" &&
    !Array.isArray(request.body) &&
    "source" in request.body &&
    typeof (request.body as { source?: unknown }).source === "string"
  ) {
    const claimedSource = (request.body as { source: string }).source.trim();
    if (claimedSource.length > 0 && claimedSource !== pat.inboxSource) {
      await safeAuditInboxDenied(request, pat.ctx.user_id);
      throw new ForbiddenError(
        "Inbox token source does not match request source",
        { code: "INBOX_SOURCE_MISMATCH" },
      );
    }
  }

  // 4. Verify live membership epoch under FORCE RLS and confirm 'inbox' module is enabled
  const domainCtx = getV1RuntimeContext(request.server);
  const inboxEnabled = await withScope(
    pat.ctx,
    (tx) => enabled(tx, "inbox"),
    {
      ...(domainCtx.scopePool ? { pool: domainCtx.scopePool } : {}),
      expectedEpoch: pat.epoch,
    },
  );
  if (!inboxEnabled) {
    await safeAuditInboxDenied(request, pat.ctx.user_id);
    throw new ForbiddenError(
      "Module 'inbox' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }

  return {
    ctx: pat.ctx,
    patId: pat.patId,
    source: pat.inboxSource,
    epoch: pat.epoch,
  };
}
