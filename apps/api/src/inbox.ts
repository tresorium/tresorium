import crypto from "node:crypto";
import {
  API_PREFIX,
  DecimalBigIntStringSchema,
  DeleteInboxAliasQuerySchema,
  detectInboxForbiddenContent,
  INBOX_PAT_SCOPE,
  IdempotencyKeyHeaderSchema,
  InboxAliasParamsSchema,
  InboxAliasResponseSchema,
  InboxEventAcceptedResponseSchema,
  InboxEventInputSchema,
  ListInboxAliasesResponseSchema,
  NoContentResponseSchema,
  PutInboxAliasBodySchema,
  validateInput,
  validateOutput,
} from "@tresorium/contracts";
import {
  assertNoForbiddenCardKeys,
  ConflictError,
  type Currency,
  detectCardSecretInText,
  DomainError,
  enabled,
  ForbiddenError,
  type Id,
  type Instant,
  NotFoundError,
  ValidationError,
} from "@tresorium/core";
import { type Tx, withScope } from "@tresorium/db";
import type { FixOptions } from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { assertInboxPatActive, enforceInboxIpRateLimit } from "./access.js";
import type { AuditDb } from "./audit.js";
import type { DocumentStorageBackend } from "./documents/store.js";
import { assertWorkspaceWritable } from "./entitlements.js";
import { registerInboxBookingRoutes } from "./inboxBookings.js";
import { authorizeInbox, type InboxAuth } from "./inboxTokens.js";
import { syncInboxExpireSchedule } from "./jobs.js";
import {
  computePayloadHash,
  getV1RuntimeContext,
  registerV1CustomRouteMetadata,
  registerV1Route,
} from "./routes.js";
import type { KekKeyring } from "./vault.js";

export const DEFAULT_INBOX_BODY_LIMIT_BYTES = 8192;
export const DEFAULT_INBOX_IDEMPOTENCY_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
export const DEFAULT_INBOX_EVENT_TTL_DAYS = 30;

export interface InboxInput {
  readonly amountMinor: string;
  readonly currency: Currency;
  readonly occurredAt: Instant;
  readonly merchant: string;
  readonly accountAlias: string;
  readonly source: string;
  readonly externalEventId: string;
}

export interface ReceiveInboxOptions {
  readonly idempotencyTtlSeconds?: number;
  readonly eventTtlDays?: number;
  /** Narrow live PAT re-check callback delegated to access.ts. */
  readonly verifyPatActive?: () => Promise<void>;
  /** Test-only hook invoked right after acquiring advisory locks and before post-lock auth re-check. */
  readonly onAfterAcquireLocks?: () => Promise<void> | void;
}

/**
 * Computes the immutable SHA-256 ingestion digest from the canonical original
 * webhook DTO so external-event deduplication compares original ingestion content
 * rather than mutable user-edited fields (`merchant`, `amount_minor`, `occurred_at`, `alias_id`).
 */
export function computeInboxIngestionDigest(canonicalDto: {
  readonly source: string;
  readonly externalEventId: string;
  readonly accountAlias: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly occurredAt: string;
  readonly merchant: string;
}): string {
  const payload = JSON.stringify([
    "tresorium:inbox-ingestion:v1",
    canonicalDto.source,
    canonicalDto.externalEventId,
    canonicalDto.accountAlias,
    canonicalDto.amountMinor,
    canonicalDto.currency,
    canonicalDto.occurredAt,
    canonicalDto.merchant,
  ]);
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

export interface RegisterInboxRoutesOptions {
  readonly bodyLimitBytes?: number;
  readonly idempotencyTtlSeconds?: number;
  readonly eventTtlDays?: number;
  readonly fxOptions?: FixOptions;
  readonly keyring?: KekKeyring;
  readonly storage?: DocumentStorageBackend;
  readonly bufferDir?: string;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

function resolveBodyLimitBytes(override?: number): number {
  const raw =
    override ??
    parsePositiveIntEnv(
      "TRESORIUM_INBOX_BODY_LIMIT_BYTES",
      DEFAULT_INBOX_BODY_LIMIT_BYTES,
    );
  return Math.max(512, Math.trunc(raw));
}

function resolveInboxIdempotencyTtlSeconds(override?: number): number {
  const raw =
    override ??
    parsePositiveIntEnv(
      "TRESORIUM_INBOX_IDEMPOTENCY_TTL_SECONDS",
      DEFAULT_INBOX_IDEMPOTENCY_TTL_SECONDS,
    );
  return Math.max(60, Math.trunc(raw));
}

function resolveInboxEventTtlSeconds(overrideDays?: number): number {
  const days =
    overrideDays ??
    parsePositiveIntEnv(
      "TRESORIUM_INBOX_EVENT_TTL_DAYS",
      DEFAULT_INBOX_EVENT_TTL_DAYS,
    );
  return Math.max(1, Math.trunc(days)) * 86_400;
}

function extractInboxIdempotencyKey(request: FastifyRequest): string {
  const raw = request.headers["idempotency-key"];
  if (typeof raw !== "string") {
    throw new DomainError(
      "A single valid Idempotency-Key header is required",
      {
        statusCode: 400,
        code: "IDEMPOTENCY_KEY_REQUIRED",
      },
    );
  }
  const parsed = IdempotencyKeyHeaderSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DomainError(
      "Idempotency-Key header must be a non-empty string up to 256 characters",
      {
        statusCode: 400,
        code: "IDEMPOTENCY_KEY_REQUIRED",
      },
    );
  }
  return parsed.data;
}

async function resolvePrivateScopeId(tx: Tx): Promise<Id> {
  const res = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.scopes
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND visibility = 'private'
       AND owner_user_id = app_rls.ctx_user_id()
     LIMIT 1`,
  );
  const scopeId = res.rows[0]?.id;
  if (!scopeId) {
    throw new ForbiddenError("Caller private scope is not provisioned", {
      code: "FORBIDDEN_SCOPE_CONTEXT",
    });
  }
  return scopeId;
}

interface ReceiveInboxInternalResult {
  readonly response: { readonly accepted: true };
  readonly replayed: boolean;
}

async function receiveInboxInternal(
  tx: Tx,
  auth: InboxAuth,
  key: string,
  input: InboxInput,
  options: ReceiveInboxOptions = {},
): Promise<ReceiveInboxInternalResult> {
  // 1. Validate idempotency key (400 if missing/blank/oversized)
  const parsedKey = IdempotencyKeyHeaderSchema.safeParse(key);
  if (!parsedKey.success) {
    throw new DomainError(
      "Idempotency-Key header must be a non-empty string up to 256 characters",
      {
        statusCode: 400,
        code: "IDEMPOTENCY_KEY_REQUIRED",
      },
    );
  }
  const idempotencyKey = parsedKey.data;

  // 2. Strict input & forbidden-secret validation (422)
  assertNoForbiddenCardKeys(input);
  const parsedInput = validateInput(InboxEventInputSchema, input);
  if (
    detectCardSecretInText(parsedInput.merchant) !== null ||
    detectInboxForbiddenContent(parsedInput.externalEventId, {
      allowEpochMsRecipeId: true,
    }) === "card_secret" ||
    detectCardSecretInText(parsedInput.accountAlias) !== null
  ) {
    throw new ValidationError(
      "Card numbers (PAN), CVV/CVC, and PIN values must never be submitted",
      { code: "CARD_SECRET_FORBIDDEN" },
    );
  }

  // 3. Re-verify PAT role, source binding, live membership epoch, and module enabled BEFORE writing
  if (
    (auth.ctx.role !== "owner" && auth.ctx.role !== "member") ||
    auth.epoch < 1n
  ) {
    throw new ForbiddenError(
      "Insufficient permissions for inbox ingestion",
      { code: "INSUFFICIENT_SCOPE" },
    );
  }
  if (parsedInput.source !== auth.source) {
    throw new ForbiddenError(
      "Inbox token source does not match event source",
      { code: "INBOX_SOURCE_MISMATCH" },
    );
  }

  const verifyLiveInboxAuth = async (lockWorkspace: boolean): Promise<void> => {
    const membershipRes = await tx.client.query<{ role: string; epoch: string }>(
      `SELECT role, epoch::text AS epoch
       FROM public.memberships
       WHERE workspace_id = app_rls.ctx_workspace_id()
         AND user_id = app_rls.ctx_user_id()
         AND status = 'active'
       LIMIT 1`,
    );
    const membership = membershipRes.rows[0];
    if (
      !membership ||
      (membership.role !== "owner" && membership.role !== "member")
    ) {
      throw new ForbiddenError("Insufficient permissions for inbox ingestion", {
        code: "INSUFFICIENT_SCOPE",
      });
    }
    if (
      !/^[1-9][0-9]*$/.test(membership.epoch) ||
      BigInt(membership.epoch) !== auth.epoch
    ) {
      throw new ForbiddenError("Workspace membership epoch has changed", {
        code: "MEMBERSHIP_EPOCH_CHANGED",
      });
    }

    if (lockWorkspace) {
      // FOR SHARE serializes cleanly with concurrent PUT /api/v1/modules (FOR UPDATE)
      // without blocking concurrent webhooks from each other.
      await tx.client.query(
        `SELECT id
         FROM public.workspaces
         WHERE id = app_rls.ctx_workspace_id()
         FOR SHARE`,
      );
    }

    const inboxEnabled = await enabled(tx, "inbox");
    if (!inboxEnabled) {
      throw new ForbiddenError(
        "Module 'inbox' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }

    if (options.verifyPatActive) {
      await options.verifyPatActive();
    } else {
      await assertInboxPatActive(undefined, {
        patId: auth.patId,
        workspaceId: auth.ctx.workspace_id,
        userId: auth.ctx.user_id,
        source: auth.source,
      });
    }
  };

  await verifyLiveInboxAuth(false);

  // 4. Canonical DTO, immutable ingestion digest, PAT+source-bound idempotency operation (<= 128 chars), and SHA-256 payload hash
  const canonicalOccurredAt = new Date(parsedInput.occurredAt).toISOString();
  const canonicalAmountMinor = BigInt(parsedInput.amountMinor).toString();
  const canonicalDto = {
    amountMinor: canonicalAmountMinor,
    currency: parsedInput.currency,
    occurredAt: canonicalOccurredAt,
    merchant: parsedInput.merchant,
    accountAlias: parsedInput.accountAlias,
    source: parsedInput.source,
    externalEventId: parsedInput.externalEventId,
  };
  const ingestionDigest = computeInboxIngestionDigest(canonicalDto);
  const operation = `inbox:${auth.patId}:${auth.source}`;
  const payloadHash = computePayloadHash({
    params: null,
    query: null,
    body: canonicalDto,
  });

  // 5. Serialize concurrent requests for this idempotency key inside the write transaction
  const idempLockKey = `tresorium:inbox:idemp:${auth.ctx.workspace_id}:${auth.ctx.user_id}:${operation}:${idempotencyKey}`;
  await tx.client.query(
    "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0))",
    [idempLockKey],
  );

  // Re-verify live PAT validity, membership, and inbox module AFTER acquiring idempotency lock
  if (options.onAfterAcquireLocks) {
    await options.onAfterAcquireLocks();
  }
  await verifyLiveInboxAuth(true);

  const existingIdempRes = await tx.client.query<{
    id: string;
    payload_hash: string;
    status_code: number | null;
    is_expired: boolean;
  }>(
    `SELECT
       id,
       payload_hash,
       status_code,
       (expires_at <= now()) AS is_expired
     FROM public.idempotency_keys
     WHERE workspace_id = $1::uuid
       AND actor_user_id = $2::uuid
       AND operation = $3::text
       AND idempotency_key = $4::text
     FOR UPDATE`,
    [auth.ctx.workspace_id, auth.ctx.user_id, operation, idempotencyKey],
  );
  const existingIdemp = existingIdempRes.rows[0];
  if (existingIdemp) {
    if (existingIdemp.is_expired) {
      await tx.client.query(
        "DELETE FROM public.idempotency_keys WHERE id = $1::uuid",
        [existingIdemp.id],
      );
    } else {
      if (existingIdemp.payload_hash !== payloadHash) {
        throw new ConflictError(
          "Idempotency-Key was already used with a different request payload",
          { code: "IDEMPOTENCY_CONFLICT" },
        );
      }
      if (existingIdemp.status_code === null) {
        throw new ConflictError("Idempotent request is already in progress", {
          code: "IDEMPOTENCY_IN_PROGRESS",
        });
      }
      return {
        response: { accepted: true },
        replayed: true,
      };
    }
  }

  // 6. Resolve caller's own private scope and private account alias (identical generic 422 on unknown OR foreign alias)
  const privateScopeId = await resolvePrivateScopeId(tx);
  const aliasRes = await tx.client.query<{ alias_id: string }>(
    `SELECT ia.id AS alias_id
     FROM public.inbox_aliases AS ia
     JOIN public.accounts AS a
       ON a.workspace_id = ia.workspace_id
      AND a.scope_id = ia.scope_id
      AND a.id = ia.account_id
     WHERE ia.workspace_id = $1::uuid
       AND ia.scope_id = $2::uuid
       AND ia.visibility = 'private'
       AND ia.owner_user_id = $3::uuid
       AND ia.alias = $4::text
       AND a.archived_at IS NULL
     LIMIT 1`,
    [
      auth.ctx.workspace_id,
      privateScopeId,
      auth.ctx.user_id,
      canonicalDto.accountAlias,
    ],
  );
  const aliasId = aliasRes.rows[0]?.alias_id;
  if (!aliasId) {
    // Generic error without details or account metadata (no existence oracle across users/accounts)
    throw new ValidationError("Invalid or unavailable inbox account alias", {
      code: "INBOX_ALIAS_INVALID",
    });
  }

  // 7. Serialize concurrent inserts for the same (source, external_event_id) in deterministic lock hierarchy
  const extLockKey = `tresorium:inbox:ext:${auth.ctx.workspace_id}:${privateScopeId}:${canonicalDto.source}:${canonicalDto.externalEventId}`;
  await tx.client.query(
    "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0))",
    [extLockKey],
  );

  // Re-verify live PAT validity, membership, and inbox module AFTER acquiring external-event lock
  await verifyLiveInboxAuth(true);

  const idempotencyTtlSeconds = resolveInboxIdempotencyTtlSeconds(
    options.idempotencyTtlSeconds,
  );
  const eventTtlSeconds = resolveInboxEventTtlSeconds(options.eventTtlDays);

  const existingEventRes = await tx.client.query<{
    id: string;
    ingestion_digest: string;
  }>(
    `SELECT
       id,
       ingestion_digest
     FROM public.inbox_events
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND source = $3::text
       AND external_event_id = $4::text
     FOR UPDATE`,
    [
      auth.ctx.workspace_id,
      privateScopeId,
      canonicalDto.source,
      canonicalDto.externalEventId,
    ],
  );

  const existingEvent = existingEventRes.rows[0];
  if (existingEvent) {
    const matchesExisting = existingEvent.ingestion_digest === ingestionDigest;

    if (!matchesExisting) {
      throw new ConflictError(
        "External event ID was already recorded with different content",
        { code: "INBOX_EXTERNAL_EVENT_CONFLICT" },
      );
    }

    await tx.client.query(
      `INSERT INTO public.idempotency_keys (
         workspace_id,
         actor_user_id,
         operation,
         idempotency_key,
         payload_hash,
         status_code,
         response_body,
         expires_at
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::text,
         $4::text,
         $5::text,
         202,
         '{"accepted":true}'::jsonb,
         now() + ($6::bigint * interval '1 second')
       )`,
      [
        auth.ctx.workspace_id,
        auth.ctx.user_id,
        operation,
        idempotencyKey,
        payloadHash,
        String(idempotencyTtlSeconds),
      ],
    );

    return {
      response: { accepted: true },
      replayed: true,
    };
  }

  // 8. Atomically insert idempotency record (30-day TTL) + pending private inbox event
  await tx.client.query(
    `INSERT INTO public.idempotency_keys (
       workspace_id,
       actor_user_id,
       operation,
       idempotency_key,
       payload_hash,
       status_code,
       response_body,
       expires_at
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::text,
       $4::text,
       $5::text,
       202,
       '{"accepted":true}'::jsonb,
       now() + ($6::bigint * interval '1 second')
     )`,
    [
      auth.ctx.workspace_id,
      auth.ctx.user_id,
      operation,
      idempotencyKey,
      payloadHash,
      String(idempotencyTtlSeconds),
    ],
  );

  await tx.client.query(
    `INSERT INTO public.inbox_events (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       alias_id,
       source,
       external_event_id,
       ingestion_digest,
       amount_minor,
       currency,
       occurred_at,
       merchant,
       state,
       expires_at
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       'private',
       $4::uuid,
       $5::text,
       $6::text,
       $7::text,
       $8::bigint,
       $9::text,
       $10::timestamptz,
       $11::text,
       'pending',
       now() + ($12::bigint * interval '1 second')
     )`,
    [
      auth.ctx.workspace_id,
      privateScopeId,
      auth.ctx.user_id,
      aliasId,
      canonicalDto.source,
      canonicalDto.externalEventId,
      ingestionDigest,
      canonicalDto.amountMinor,
      canonicalDto.currency,
      canonicalDto.occurredAt,
      canonicalDto.merchant,
      String(eventTtlSeconds),
    ],
  );

  // Ensure the caller's private inbox.expire periodic schedule is registered (fast no-op when already enabled)
  await syncInboxExpireSchedule(tx, { enabled: true });

  return {
    response: { accepted: true },
    replayed: false,
  };
}

/**
 * Accepts a minimal incoming inbox event into the caller's strictly private
 * waiting room (`public.inbox_events`, `state = 'pending'`) atomically with
 * its 30-day `public.idempotency_keys` record.
 */
export async function receiveInbox(
  tx: Tx,
  auth: InboxAuth,
  key: string,
  input: InboxInput,
  options: ReceiveInboxOptions = {},
): Promise<{ accepted: true }> {
  const outcome = await receiveInboxInternal(tx, auth, key, input, options);
  return { accepted: outcome.response.accepted };
}

interface InboxAliasJoinRow {
  readonly id: string;
  readonly alias: string;
  readonly account_id: string;
  readonly account_name: string;
  readonly account_currency: string;
  readonly account_kind: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

function mapAliasRow(row: InboxAliasJoinRow) {
  return {
    id: row.id,
    alias: row.alias,
    accountId: row.account_id,
    accountName: row.account_name,
    accountCurrency: row.account_currency,
    accountKind: row.account_kind as
      | "checking"
      | "savings"
      | "cash"
      | "credit"
      | "payment"
      | "subaccount",
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    revision: row.revision,
  };
}

export function registerInboxRoutes(
  app: FastifyInstance,
  options: RegisterInboxRoutesOptions = {},
): void {
  const bodyLimit = resolveBodyLimitBytes(options.bodyLimitBytes);
  const fullWebhookPath = `${API_PREFIX}/inbox`;
  const webhookSummary =
    "Receive a minimal private inbox event via an isolated write:inbox PAT (strict 8 KiB limit, 30-day idempotency, PG rate limits, zero account/balance disclosure)";

  // 1. Dedicated PAT-only webhook endpoint (registered via registerV1CustomRouteMetadata + authorizeInbox, ZERO session fallback)
  registerV1CustomRouteMetadata(app, {
    method: "POST",
    path: "/inbox",
    fullPath: fullWebhookPath,
    scope: INBOX_PAT_SCOPE,
    authMode: "pat_only",
    moduleKey: "inbox",
    idempotent: true,
    bodySchema: InboxEventInputSchema,
    responseSchema: InboxEventAcceptedResponseSchema,
    requestContentType: "application/json",
    responseContentType: "application/json",
    summary: webhookSummary,
    tags: ["inbox"],
  });

  app.route({
    method: "POST",
    url: fullWebhookPath,
    bodyLimit,
    config: {
      v1OpenApi: {
        method: "POST",
        fullPath: fullWebhookPath,
        scope: INBOX_PAT_SCOPE,
        authMode: "pat_only",
        moduleKey: "inbox",
        idempotent: true,
        bodySchema: InboxEventInputSchema,
        responseSchema: InboxEventAcceptedResponseSchema,
        requestContentType: "application/json",
        responseContentType: "application/json",
        summary: webhookSummary,
        tags: ["inbox"],
      },
    },
    onRequest: async (request) => {
      await enforceInboxIpRateLimit(request);
    },
    handler: async (request, reply) => {
      reply.header("x-request-id", request.id);
      reply.header("cache-control", "no-store");
      reply.header("pragma", "no-cache");

      const auth = await authorizeInbox(request);
      const domainCtx = getV1RuntimeContext(app);
      if (domainCtx.entitlementProvider) {
        await assertWorkspaceWritable(
          auth.ctx.workspace_id,
          domainCtx.entitlementProvider,
          domainCtx.now ? new Date(domainCtx.now()) : undefined,
        );
      }

      const idempotencyKey = extractInboxIdempotencyKey(request);

      if (request.isMultipart()) {
        throw new ValidationError(
          "Attachments and multipart payloads are forbidden on inbox webhook",
          { code: "ATTACHMENT_FORBIDDEN" },
        );
      }

      if (
        !request.body ||
        typeof request.body !== "object" ||
        Array.isArray(request.body)
      ) {
        throw new ValidationError("Inbox event payload must be a JSON object", {
          code: "VALIDATION_ERROR",
        });
      }

      assertNoForbiddenCardKeys(request.body);
      const parsedInput = validateInput(InboxEventInputSchema, request.body);

      const outcome = await withScope(
        auth.ctx,
        (tx) =>
          receiveInboxInternal(
            tx,
            auth,
            idempotencyKey,
            parsedInput as InboxInput,
            {
              ...(options.idempotencyTtlSeconds !== undefined
                ? { idempotencyTtlSeconds: options.idempotencyTtlSeconds }
                : {}),
              ...(options.eventTtlDays !== undefined
                ? { eventTtlDays: options.eventTtlDays }
                : {}),
              verifyPatActive: () =>
                assertInboxPatActive(app, {
                  patId: auth.patId,
                  workspaceId: auth.ctx.workspace_id,
                  userId: auth.ctx.user_id,
                  source: auth.source,
                }),
            },
          ),
        {
          ...(domainCtx.scopePool ? { pool: domainCtx.scopePool } : {}),
          expectedEpoch: auth.epoch,
        },
      );

      const validatedBody = validateOutput(
        InboxEventAcceptedResponseSchema,
        outcome.response,
      );
      if (outcome.replayed) {
        reply.header("idempotency-replayed", "true");
      }
      return reply.code(202).send(validatedBody);
    },
  });

  // 2. Session-only private account alias listing
  registerV1Route(app, {
    method: "GET",
    path: "/inbox/aliases",
    scope: "read:accounts",
    requireSessionOnly: true,
    moduleKey: "inbox",
    summary:
      "List the caller's configured private inbox account aliases (session-only)",
    tags: ["inbox"],
    responseSchema: ListInboxAliasesResponseSchema,
    handler: async ({ ctx, withScope: runScoped }) => {
      const aliases = await runScoped(async (tx) => {
        const privateScopeId = await resolvePrivateScopeId(tx);
        const res = await tx.client.query<InboxAliasJoinRow>(
          `SELECT
             ia.id,
             ia.alias,
             ia.account_id,
             a.name AS account_name,
             a.currency AS account_currency,
             a.kind AS account_kind,
             ia.created_at,
             ia.updated_at,
             ia.revision::text AS revision
           FROM public.inbox_aliases AS ia
           JOIN public.accounts AS a
             ON a.workspace_id = ia.workspace_id
            AND a.scope_id = ia.scope_id
            AND a.id = ia.account_id
           WHERE ia.workspace_id = $1::uuid
             AND ia.scope_id = $2::uuid
             AND ia.visibility = 'private'
             AND ia.owner_user_id = $3::uuid
           ORDER BY ia.alias ASC`,
          [ctx.workspace_id, privateScopeId, ctx.user_id],
        );
        return res.rows.map(mapAliasRow);
      });

      return {
        statusCode: 200,
        body: { aliases },
      };
    },
  });

  // 3. Session-only private account alias upsert (can ONLY target caller's own active private account)
  registerV1Route(app, {
    method: "PUT",
    path: "/inbox/aliases/:alias",
    scope: "write:accounts",
    requireSessionOnly: true,
    moduleKey: "inbox",
    idempotent: true,
    summary:
      "Create or update a private inbox account alias targeting only the caller's own active private account (session-only)",
    tags: ["inbox"],
    paramsSchema: InboxAliasParamsSchema,
    bodySchema: PutInboxAliasBodySchema,
    responseSchema: InboxAliasResponseSchema,
    handler: async ({ ctx, params, body, tx }) => {
      const privateScopeId = await resolvePrivateScopeId(tx!);

      // Strictly require an active account in the caller's own private scope (never shared, never foreign)
      const accRes = await tx!.client.query<{
        id: string;
        name: string;
        currency: string;
        kind: string;
      }>(
        `SELECT id, name, currency, kind
         FROM public.accounts
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND visibility = 'private'
           AND owner_user_id = $3::uuid
           AND id = $4::uuid
           AND archived_at IS NULL
         LIMIT 1`,
        [ctx.workspace_id, privateScopeId, ctx.user_id, body.accountId],
      );
      const account = accRes.rows[0];
      if (!account) {
        throw new ValidationError(
          "Inbox aliases can only target your own active private account",
          { code: "INVALID_PRIVATE_ACCOUNT" },
        );
      }

      const existingRes = await tx!.client.query<{
        id: string;
        revision: string;
      }>(
        `SELECT id, revision::text AS revision
         FROM public.inbox_aliases
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND visibility = 'private'
           AND owner_user_id = $3::uuid
           AND alias = $4::text
         LIMIT 1
         FOR UPDATE`,
        [ctx.workspace_id, privateScopeId, ctx.user_id, params.alias],
      );
      const existingAlias = existingRes.rows[0];

      let row: {
        id: string;
        alias: string;
        account_id: string;
        created_at: Date | string;
        updated_at: Date | string;
        revision: string;
      };

      if (existingAlias) {
        if (
          body.expectedRevision !== undefined &&
          BigInt(existingAlias.revision) !== BigInt(body.expectedRevision)
        ) {
          throw new ConflictError("Inbox alias was modified concurrently", {
            code: "REVISION_CONFLICT",
            details: {
              expectedRevision: body.expectedRevision,
              currentRevision: existingAlias.revision,
            },
          });
        }
        const updRes = await tx!.client.query<typeof row>(
          `UPDATE public.inbox_aliases
           SET account_id = $2::uuid,
               updated_at = now(),
               revision = revision + 1
           WHERE id = $1::uuid
           RETURNING id, alias, account_id, created_at, updated_at, revision::text AS revision`,
          [existingAlias.id, account.id],
        );
        row = updRes.rows[0]!;
      } else {
        if (body.expectedRevision !== undefined) {
          throw new ConflictError(
            "Inbox alias does not exist at the expected revision",
            {
              code: "REVISION_CONFLICT",
              details: {
                expectedRevision: body.expectedRevision,
              },
            },
          );
        }
        try {
          const insRes = await tx!.client.query<typeof row>(
            `INSERT INTO public.inbox_aliases (
               workspace_id,
               scope_id,
               owner_user_id,
               visibility,
               alias,
               account_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::text, $5::uuid)
             RETURNING id, alias, account_id, created_at, updated_at, revision::text AS revision`,
            [
              ctx.workspace_id,
              privateScopeId,
              ctx.user_id,
              params.alias,
              account.id,
            ],
          );
          row = insRes.rows[0]!;
        } catch (err) {
          if (
            err &&
            typeof err === "object" &&
            (err as { code?: unknown }).code === "23505"
          ) {
            throw new ConflictError(
              "Inbox alias was created concurrently; refresh and retry with expectedRevision",
              { code: "REVISION_CONFLICT", cause: err },
            );
          }
          throw err;
        }
      }

      await syncInboxExpireSchedule(tx!, { enabled: true });

      return {
        statusCode: 200,
        body: {
          alias: mapAliasRow({
            id: row.id,
            alias: row.alias,
            account_id: row.account_id,
            account_name: account.name,
            account_currency: account.currency,
            account_kind: account.kind,
            created_at: row.created_at,
            updated_at: row.updated_at,
            revision: row.revision,
          }),
        },
      };
    },
  });

  // 4. Session-only private account alias deletion (supports optimistic concurrency via expectedRevision)
  registerV1Route(app, {
    method: "DELETE",
    path: "/inbox/aliases/:alias",
    scope: "write:accounts",
    requireSessionOnly: true,
    moduleKey: "inbox",
    idempotent: true,
    summary:
      "Delete an unused private inbox account alias (session-only; 409 if referenced by existing inbox events or revision mismatch)",
    tags: ["inbox"],
    paramsSchema: InboxAliasParamsSchema,
    querySchema: DeleteInboxAliasQuerySchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ ctx, params, query, request, tx }) => {
      let expectedRevision: bigint | undefined;
      if (query.expectedRevision !== undefined) {
        expectedRevision = BigInt(query.expectedRevision);
      } else {
        const rawHeader = request.headers["x-expected-revision"];
        if (rawHeader !== undefined) {
          if (typeof rawHeader !== "string") {
            throw new ValidationError(
              "x-expected-revision header must be a single decimal integer string",
              { code: "VALIDATION_ERROR" },
            );
          }
          const parsedHeader = DecimalBigIntStringSchema.safeParse(
            rawHeader.trim(),
          );
          if (!parsedHeader.success) {
            throw new ValidationError(
              "x-expected-revision header must be a canonical decimal integer string",
              { code: "VALIDATION_ERROR" },
            );
          }
          expectedRevision = BigInt(parsedHeader.data);
        }
      }

      const privateScopeId = await resolvePrivateScopeId(tx!);
      const existingRes = await tx!.client.query<{
        id: string;
        revision: string;
      }>(
        `SELECT id, revision::text AS revision
         FROM public.inbox_aliases
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND visibility = 'private'
           AND owner_user_id = $3::uuid
           AND alias = $4::text
         LIMIT 1
         FOR UPDATE`,
        [ctx.workspace_id, privateScopeId, ctx.user_id, params.alias],
      );
      const existingAlias = existingRes.rows[0];
      if (!existingAlias) {
        throw new NotFoundError("Inbox alias not found", {
          code: "NOT_FOUND",
        });
      }
      if (
        expectedRevision !== undefined &&
        BigInt(existingAlias.revision) !== expectedRevision
      ) {
        throw new ConflictError("Inbox alias was modified concurrently", {
          code: "REVISION_CONFLICT",
          details: {
            expectedRevision: expectedRevision.toString(10),
            currentRevision: existingAlias.revision,
          },
        });
      }

      try {
        await tx!.client.query(
          `DELETE FROM public.inbox_aliases
           WHERE id = $1::uuid`,
          [existingAlias.id],
        );
      } catch (err) {
        const pgCode =
          err && typeof err === "object"
            ? (err as { code?: unknown }).code
            : undefined;
        if (pgCode === "23001" || pgCode === "23503") {
          throw new ConflictError(
            "Inbox alias is referenced by existing inbox events and cannot be deleted",
            { code: "INBOX_ALIAS_IN_USE" },
          );
        }
        throw err;
      }

      return {
        statusCode: 204 as const,
      };
    },
  });

  // 5. Session-only inbox review, edit, accept, and reject routes
  registerInboxBookingRoutes(app, {
    ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
    ...(options.keyring ? { keyring: options.keyring } : {}),
    ...(options.storage ? { storage: options.storage } : {}),
    ...(options.bufferDir ? { bufferDir: options.bufferDir } : {}),
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  });
}
