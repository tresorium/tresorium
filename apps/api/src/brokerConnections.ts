import crypto from "node:crypto";
import {
  type BindBrokerAccountsBodyDto,
  BindBrokerAccountsBodySchema,
  type BrokerConnectionDto,
  BrokerConnectionIdParamsSchema,
  BrokerConnectionResponseSchema,
  ConnectBrokerBodySchema,
  type DisconnectBrokerResponseDto,
  DisconnectBrokerResponseSchema,
  ListBrokerConnectionsResponseSchema,
} from "@tresorium/contracts";
import {
  assertReadOnly,
  type BrokerGrant,
  type BrokerRef,
  type BrokerSyncProvider,
  type Ctx,
  ForbiddenError,
  type Id,
  NotFoundError,
  type Scope,
  ValidationError,
} from "@tresorium/core";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { requireFreshSession } from "./auth.js";
import { registerV1Route } from "./routes.js";
import { type Envelope, type KekKeyring, open, seal } from "./vault.js";

export interface BrokerConnectionOptions {
  readonly keyring?: KekKeyring;
}

export interface RegisterBrokerConnectionRoutesOptions {
  readonly keyring?: KekKeyring;
  readonly providers?: ReadonlyMap<string, BrokerSyncProvider>;
}

interface SealedBrokerCredentialPayload {
  readonly v: 1;
  readonly method: BrokerGrant["method"];
  readonly remoteRefId: Id;
  readonly secretBase64: string;
}

interface BrokerCredRow {
  key_id: string;
  dek_version: number;
  nonce: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
}

interface BrokerConnRow {
  id: string;
  workspace_id: string;
  scope_id: string;
  owner_user_id: string;
  provider: string;
  status: "pending" | "active" | "paused_drift" | "revoked" | "error";
  checked_at: Date | string | null;
  proof_version: string;
  created_at: Date | string;
  updated_at: Date | string;
  revision: string;
}

interface BrokerAccRow {
  id: string;
  connection_id: string;
  remote_ref: string;
  portfolio_id: string | null;
  active: boolean;
}

function toIso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

async function resolveOwnerPrivateScope(tx: Tx, ctx: Ctx): Promise<Scope> {
  const res = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.scopes
     WHERE workspace_id = $1::uuid
       AND owner_user_id = $2::uuid
       AND visibility = 'private'
     LIMIT 1`,
    [ctx.workspace_id, ctx.user_id],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Private scope not found for user");
  }
  return {
    scope_id: row.id,
    workspace_id: ctx.workspace_id,
    owner_user_id: ctx.user_id,
    visibility: "private",
  };
}

function encodeSealedPayload(
  method: BrokerGrant["method"],
  remoteRefId: Id,
  secret: Uint8Array,
): Uint8Array {
  const payload: SealedBrokerCredentialPayload = {
    v: 1,
    method,
    remoteRefId,
    secretBase64: Buffer.from(secret).toString("base64"),
  };
  return new TextEncoder().encode(JSON.stringify(payload));
}

function decodeSealedPayload(
  plaintext: Uint8Array,
  fallbackConnectionId: Id,
): {
  readonly method: BrokerGrant["method"];
  readonly remoteRefId: Id;
  readonly secret: Uint8Array;
} {
  try {
    const parsed = JSON.parse(
      new TextDecoder().decode(plaintext),
    ) as Partial<SealedBrokerCredentialPayload>;
    if (
      parsed &&
      parsed.v === 1 &&
      (parsed.method === "oauth" ||
        parsed.method === "report" ||
        parsed.method === "api") &&
      typeof parsed.remoteRefId === "string" &&
      typeof parsed.secretBase64 === "string"
    ) {
      return {
        method: parsed.method,
        remoteRefId: parsed.remoteRefId,
        secret: new Uint8Array(Buffer.from(parsed.secretBase64, "base64")),
      };
    }
  } catch {
    // Legacy raw-bytes fallback
  }
  return {
    method: "api",
    remoteRefId: fallbackConnectionId,
    secret: new Uint8Array(plaintext),
  };
}

/**
 * Opens the sealed broker credential for a connection and returns the decrypted grant + remote BrokerRef.
 * Caller MUST zero `secret.fill(0)` immediately after use!
 */
export async function openBrokerCredential(
  tx: Tx,
  ctx: Ctx,
  connectionId: Id,
  providerId: string,
  options: BrokerConnectionOptions = {},
): Promise<{
  readonly ref: BrokerRef;
  readonly grant: BrokerGrant;
}> {
  const privateScope = await resolveOwnerPrivateScope(tx, ctx);
  const credRes = await tx.client.query<BrokerCredRow>(
    `SELECT key_id, dek_version, nonce, tag, ciphertext
     FROM public.broker_credentials
     WHERE workspace_id = $1::uuid
       AND connection_id = $2::uuid
       AND owner_user_id = $3::uuid`,
    [ctx.workspace_id, connectionId, ctx.user_id],
  );
  const row = credRes.rows[0];
  if (!row) {
    throw new NotFoundError("Broker credentials not found");
  }
  const envelope: Envelope = {
    keyId: row.key_id,
    version: row.dek_version,
    nonce: new Uint8Array(row.nonce),
    tag: new Uint8Array(row.tag),
    ciphertext: new Uint8Array(row.ciphertext),
  };
  const plaintext = await open(tx, privateScope, connectionId, envelope, {
    ...(options.keyring ? { keyring: options.keyring } : {}),
  });
  try {
    const decoded = decodeSealedPayload(plaintext, connectionId);
    return {
      ref: { id: decoded.remoteRefId, provider: providerId },
      grant: { method: decoded.method, secret: decoded.secret },
    };
  } finally {
    plaintext.fill(0);
  }
}

async function hydrateConnections(
  tx: Tx,
  rows: readonly BrokerConnRow[],
): Promise<BrokerConnectionDto[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const accRes = await tx.client.query<BrokerAccRow>(
    `SELECT id, connection_id, remote_ref, portfolio_id, active
     FROM public.broker_accounts
     WHERE connection_id = ANY($1::uuid[])
     ORDER BY remote_ref ASC`,
    [ids],
  );
  const byConn = new Map<string, BrokerAccRow[]>();
  for (const a of accRes.rows) {
    const arr = byConn.get(a.connection_id) ?? [];
    arr.push(a);
    byConn.set(a.connection_id, arr);
  }
  return rows.map((r) => ({
    id: r.id,
    provider: r.provider,
    status: r.status,
    checkedAt: r.checked_at ? toIso(r.checked_at) : null,
    proofVersion: r.proof_version,
    accounts: (byConn.get(r.id) ?? []).map((a) => ({
      id: a.id,
      remoteRef: a.remote_ref,
      portfolioId: a.portfolio_id,
      active: a.active,
    })),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
    revision: r.revision,
  }));
}

/**
 * M3v2-40: Verifies proven read-only permissions BEFORE sealing or persisting anything.
 * Persists ONLY the selected subset of verified accounts and seals the credential + remoteRefId.
 */
export async function connectBroker(
  tx: Tx,
  ctx: Ctx,
  provider: BrokerSyncProvider,
  input: BrokerGrant,
  accounts: readonly string[],
  options: BrokerConnectionOptions = {},
): Promise<Id> {
  if (!accounts || accounts.length === 0) {
    throw new ValidationError("At least one broker account must be selected");
  }
  const uniqueSelected = [
    ...new Set(accounts.map((a) => a.trim()).filter(Boolean)),
  ];
  if (uniqueSelected.length === 0) {
    throw new ValidationError("At least one non-empty account ref is required");
  }

  // 1. Connect and verify strictly proven read-only permissions BEFORE any DB write or sealing
  const ref = await provider.connect(ctx, input);
  const proof = await provider.verifyPermissions(ctx, ref);
  assertReadOnly(proof, {
    expectedRef: ref,
    requiredAccounts: uniqueSelected,
  });

  // 2. Resolve caller's strictly private scope & seal secret + remoteRefId + method via DEK/KEK
  const privateScope = await resolveOwnerPrivateScope(tx, ctx);
  const connId = crypto.randomUUID();
  const payloadBytes = encodeSealedPayload(input.method, ref.id, input.secret);
  let envelope: Envelope;
  try {
    envelope = await seal(tx, privateScope, connId, payloadBytes, {
      ...(options.keyring ? { keyring: options.keyring } : {}),
    });
  } finally {
    payloadBytes.fill(0);
  }

  // 3. Persist connection, encrypted credential, and ONLY selected verified accounts
  await tx.client.query(
    `INSERT INTO public.broker_connections (
       id, workspace_id, scope_id, owner_user_id, visibility,
       provider, status, checked_at, proof_version, created_by
     )
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5, 'active', $6::timestamptz, 1, $4::uuid)`,
    [
      connId,
      ctx.workspace_id,
      privateScope.scope_id,
      ctx.user_id,
      provider.id.trim().toLowerCase(),
      proof.checkedAt,
    ],
  );

  await tx.client.query(
    `INSERT INTO public.broker_credentials (
       workspace_id, scope_id, owner_user_id, visibility,
       connection_id, key_id, dek_version, nonce, tag, ciphertext
     )
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5, $6, $7, $8, $9)`,
    [
      ctx.workspace_id,
      privateScope.scope_id,
      ctx.user_id,
      connId,
      envelope.keyId,
      envelope.version,
      Buffer.from(envelope.nonce),
      Buffer.from(envelope.tag),
      Buffer.from(envelope.ciphertext),
    ],
  );

  for (const remoteRef of uniqueSelected) {
    await tx.client.query(
      `INSERT INTO public.broker_accounts (
         workspace_id, scope_id, owner_user_id, visibility,
         connection_id, remote_ref, portfolio_id, active
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5, NULL, true)`,
      [ctx.workspace_id, privateScope.scope_id, ctx.user_id, connId, remoteRef],
    );
  }

  return connId;
}

/**
 * M3v2-40: Always-available consent revocation (`DELETE /brokers/:id` outside `moduleKey`).
 * Stops local pending/dispatched/retry jobs, attempts remote revoke with stored BrokerRef,
 * deletes encrypted credential, marks connection `revoked` and accounts inactive,
 * and preserves all imported ledger history.
 */
export async function disconnectBroker(
  tx: Tx,
  ctx: Ctx,
  id: Id,
  provider?: BrokerSyncProvider,
  options: BrokerConnectionOptions = {},
): Promise<DisconnectBrokerResponseDto> {
  const connRes = await tx.client.query<BrokerConnRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, provider, status,
            checked_at, proof_version::text AS proof_version,
            created_at, updated_at, revision::text AS revision
     FROM public.broker_connections
     WHERE workspace_id = $1::uuid
       AND id = $2::uuid
       AND owner_user_id = $3::uuid`,
    [ctx.workspace_id, id, ctx.user_id],
  );
  const conn = connRes.rows[0];
  if (!conn) {
    throw new NotFoundError("Broker connection not found");
  }

  // 1. Cancel any pending, dispatched, or retry local broker_sync.pull jobs (satisfies rls_update_app_cancel)
  await tx.client.query(
    `UPDATE public.job_outbox
     SET status = 'cancelled',
         cancelled_at = now(),
         cancel_reason = 'broker_disconnect',
         lease_expires_at = NULL,
         updated_at = now()
     WHERE workspace_id = $1::uuid
       AND kind = 'broker_sync.pull'
       AND resource_id = $2::uuid
       AND status IN ('pending', 'dispatched', 'retry')`,
    [ctx.workspace_id, id],
  );

  // 2. Always invoke provider.revoke() to clear any in-memory adapter session map (I9),
  //    and attempt remote revocation when supported.
  let manualRevokeRequired = !provider || !provider.capabilities().remoteRevoke;
  let manualRevokeMessage: string | null = manualRevokeRequired
    ? "Local credentials were deleted and sync stopped. If you created a manual API key or Flex token, revoke it in your broker portal as well."
    : null;
  if (provider) {
    let remoteRef: BrokerRef = { id, provider: conn.provider };
    try {
      const opened = await openBrokerCredential(
        tx,
        ctx,
        id,
        conn.provider,
        options,
      );
      remoteRef = opened.ref;
      opened.grant.secret.fill(0);
    } catch {
      // Fallback to local id if credential already deleted
    }
    try {
      await provider.revoke(ctx, remoteRef);
    } catch {
      manualRevokeRequired = true;
      manualRevokeMessage =
        "Remote revocation at the broker did not succeed; local credentials were deleted. Please revoke the API key or token directly in your broker's security settings.";
    }
  }

  // 3. Delete encrypted credentials and mark connection revoked + accounts inactive (preserve history!)
  await tx.client.query(
    `DELETE FROM public.broker_credentials
     WHERE workspace_id = $1::uuid
       AND connection_id = $2::uuid
       AND owner_user_id = $3::uuid`,
    [ctx.workspace_id, id, ctx.user_id],
  );

  await tx.client.query(
    `UPDATE public.broker_accounts
     SET active = false, updated_at = now(), revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND connection_id = $2::uuid
       AND owner_user_id = $3::uuid`,
    [ctx.workspace_id, id, ctx.user_id],
  );

  await tx.client.query(
    `UPDATE public.broker_connections
     SET status = 'revoked', updated_at = now(), revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND id = $2::uuid
       AND owner_user_id = $3::uuid`,
    [ctx.workspace_id, id, ctx.user_id],
  );

  return {
    id,
    status: "revoked",
    credentialsDeleted: true,
    historyPreserved: true,
    manualRevokeRequired,
    manualRevokeMessage,
  };
}

export async function listBrokerConnections(
  tx: Tx,
  ctx: Ctx,
): Promise<BrokerConnectionDto[]> {
  const res = await tx.client.query<BrokerConnRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, provider, status,
            checked_at, proof_version::text AS proof_version,
            created_at, updated_at, revision::text AS revision
     FROM public.broker_connections
     WHERE workspace_id = $1::uuid
       AND owner_user_id = $2::uuid
     ORDER BY created_at DESC, id ASC`,
    [ctx.workspace_id, ctx.user_id],
  );
  return hydrateConnections(tx, res.rows);
}

export async function bindBrokerAccounts(
  tx: Tx,
  ctx: Ctx,
  connectionId: Id,
  body: BindBrokerAccountsBodyDto,
): Promise<BrokerConnectionDto> {
  const connRes = await tx.client.query<BrokerConnRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, provider, status,
            checked_at, proof_version::text AS proof_version,
            created_at, updated_at, revision::text AS revision
     FROM public.broker_connections
     WHERE workspace_id = $1::uuid
       AND id = $2::uuid
       AND owner_user_id = $3::uuid`,
    [ctx.workspace_id, connectionId, ctx.user_id],
  );
  const conn = connRes.rows[0];
  if (!conn) {
    throw new NotFoundError("Broker connection not found");
  }

  // Verify every portfolioId belongs to the caller's own private scope
  const portfolioIds = body.accounts
    .map((a) => a.portfolioId)
    .filter((id): id is string => Boolean(id));
  if (portfolioIds.length > 0) {
    const uniqueP = [...new Set(portfolioIds)];
    const pRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.portfolios
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND owner_user_id = $3::uuid
         AND visibility = 'private'
         AND id = ANY($4::uuid[])`,
      [ctx.workspace_id, conn.scope_id, ctx.user_id, uniqueP],
    );
    if (pRes.rows.length !== uniqueP.length) {
      throw new ValidationError(
        "Broker accounts can only bind to the connection owner's private portfolios",
      );
    }
  }

  for (const acc of body.accounts) {
    const upd = await tx.client.query(
      `UPDATE public.broker_accounts
       SET portfolio_id = $4::uuid,
           active = $5,
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND connection_id = $2::uuid
         AND remote_ref = $3
         AND owner_user_id = $6::uuid`,
      [
        ctx.workspace_id,
        connectionId,
        acc.remoteRef,
        acc.portfolioId,
        acc.active,
        ctx.user_id,
      ],
    );
    if (upd.rowCount === 0) {
      throw new NotFoundError(
        `Broker account '${acc.remoteRef}' not found on connection`,
      );
    }
  }

  const [hydrated] = await hydrateConnections(tx, [conn]);
  return hydrated!;
}

export function registerBrokerConnectionRoutes(
  app: FastifyInstance,
  options: RegisterBrokerConnectionRoutesOptions = {},
): void {
  registerV1Route(app, {
    method: "GET",
    path: "/brokers",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "broker_sync",
    summary:
      "List the authenticated user's strictly private broker connections and mapped accounts",
    tags: ["broker-sync"],
    responseSchema: ListBrokerConnectionsResponseSchema,
    handler: async ({ withScope: runScoped, ctx }) => {
      const connections = await runScoped((tx) =>
        listBrokerConnections(tx, ctx),
      );
      return { statusCode: 200, body: { connections } };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/brokers/connect",
    scope: "write:accounts",
    requireSessionOnly: true,
    moduleKey: "broker_sync",
    idempotent: false,
    summary:
      "Verify read-only broker permissions, seal API secret via DEK/KEK, and bind selected verified accounts (requires fresh reauthentication; never cached in idempotency store)",
    tags: ["broker-sync"],
    bodySchema: ConnectBrokerBodySchema,
    responseSchema: BrokerConnectionResponseSchema,
    handler: async ({ request, withScope: runScoped, ctx, body }) => {
      await requireFreshSession(request, { expectedUserId: ctx.user_id });

      const providerKey = body.provider.trim().toLowerCase();
      const provider = options.providers?.get(providerKey);
      if (!provider) {
        throw new ForbiddenError(
          `Broker provider '${providerKey}' is not active in the public registry (file-only mode; CSV import remains available)`,
          { code: "BROKER_PROVIDER_FILE_ONLY" },
        );
      }
      const secretBytes = new TextEncoder().encode(body.secret);
      try {
        const connection = await runScoped(async (tx) => {
          const connId = await connectBroker(
            tx,
            ctx,
            provider,
            { method: body.method, secret: secretBytes },
            body.accounts,
            { ...(options.keyring ? { keyring: options.keyring } : {}) },
          );
          const list = await listBrokerConnections(tx, ctx);
          return list.find((c) => c.id === connId)!;
        });
        return { statusCode: 201, body: { connection } };
      } finally {
        secretBytes.fill(0);
      }
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/brokers/:id/accounts",
    scope: "write:accounts",
    requireSessionOnly: true,
    moduleKey: "broker_sync",
    idempotent: true,
    summary:
      "Bind selected verified broker accounts to the connection owner's private portfolios (requires fresh reauthentication)",
    tags: ["broker-sync"],
    paramsSchema: BrokerConnectionIdParamsSchema,
    bodySchema: BindBrokerAccountsBodySchema,
    responseSchema: BrokerConnectionResponseSchema,
    handler: async ({ request, withScope: runScoped, ctx, params, body }) => {
      await requireFreshSession(request, { expectedUserId: ctx.user_id });

      const connection = await runScoped((tx) =>
        bindBrokerAccounts(tx, ctx, params.id, body),
      );
      return { statusCode: 200, body: { connection } };
    },
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/brokers/:id",
    scope: "write:accounts",
    requireSessionOnly: true,
    capability: "consent_revocation",
    idempotent: true,
    summary:
      "Revoke broker connection, delete encrypted credentials, and preserve imported history (always-available consent_revocation capability; requires fresh reauthentication)",
    tags: ["broker-sync"],
    paramsSchema: BrokerConnectionIdParamsSchema,
    responseSchema: DisconnectBrokerResponseSchema,
    handler: async ({ request, withScope: runScoped, ctx, params }) => {
      await requireFreshSession(request, { expectedUserId: ctx.user_id });

      const result = await runScoped(async (tx) => {
        const pRes = await tx.client.query<{ provider: string }>(
          `SELECT provider FROM public.broker_connections
           WHERE workspace_id = $1::uuid AND id = $2::uuid AND owner_user_id = $3::uuid`,
          [ctx.workspace_id, params.id, ctx.user_id],
        );
        const providerKey = pRes.rows[0]?.provider;
        const provider = providerKey
          ? options.providers?.get(providerKey)
          : undefined;
        return disconnectBroker(tx, ctx, params.id, provider, {
          ...(options.keyring ? { keyring: options.keyring } : {}),
        });
      });
      return { statusCode: 200, body: result };
    },
  });
}
