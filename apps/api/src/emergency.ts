import crypto from "node:crypto";
import {
  type CreateEmergencyVaultItemBodyDto,
  CreateEmergencyVaultItemBodySchema,
  type EmergencyVaultItemDto,
  EmergencyVaultItemIdParamsSchema,
  EmergencyVaultItemResponseSchema,
  type EmergencyVaultListResponseDto,
  EmergencyVaultListResponseSchema,
  ListEmergencyVaultItemsQuerySchema,
  type UpdateEmergencyVaultItemBodyDto,
  UpdateEmergencyVaultItemBodySchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  ConflictError,
  type Ctx,
  type Day,
  type EmergencySection,
  type Id,
  isEmergencySection,
  NotFoundError,
  type Scope,
  VAULT_SECRET_DETECTION_LIMITATION_NOTE,
  ValidationError,
  type VaultItem,
  type View,
  type Visibility,
  validateVaultItem,
} from "@tresorium/core";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  EMERGENCY_VAULT_REVIEW_JOB_KIND,
  getJobHandler,
  type JobHandler,
  registerJobHandler,
  syncEmergencyVaultReviewSchedule,
} from "./jobs.js";
import { registerV1Route } from "./routes.js";
import { type Envelope, type KekKeyring, open, seal } from "./vault.js";
import {
  DEFAULT_VIEW,
  parseViewParam,
  visibleScopes,
} from "./visibility.js";

export interface SaveVaultItemOptions {
  readonly keyring?: KekKeyring;
  readonly reviewOn?: Day | null;
}

export interface UpdateVaultItemOptions {
  readonly keyring?: KekKeyring;
}

export interface ListVaultItemsOptions {
  readonly view?: View;
  readonly section?: EmergencySection;
  readonly keyring?: KekKeyring;
  readonly asOf?: Day;
}

export interface RegisterEmergencyRoutesOptions {
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

interface EmergencyItemDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly section: EmergencySection;
  readonly key_id: string;
  readonly dek_version: number;
  readonly nonce: Buffer;
  readonly tag: Buffer;
  readonly ciphertext: Buffer;
  readonly review_on: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface SealedVaultItemPayload {
  readonly v: 1;
  readonly item: VaultItem;
}

function toIsoInstant(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toIsoDayOrNull(value: Date | string | null | undefined): Day | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return assertIsoDay(value.toISOString().slice(0, 10));
  return assertIsoDay(String(value).slice(0, 10));
}

function encodeVaultItem(item: VaultItem): Uint8Array {
  const payload: SealedVaultItemPayload = {
    v: 1,
    item,
  };
  return new TextEncoder().encode(JSON.stringify(payload));
}

function decodeAndValidateVaultItem(plaintext: Uint8Array): VaultItem {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
  } catch {
    throw new ValidationError("Corrupted Emergency Vault payload", {
      code: "VAULT_CORRUPTED_PAYLOAD",
    });
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed as { v?: unknown }).v !== 1 ||
    !("item" in parsed)
  ) {
    throw new ValidationError("Unsupported Emergency Vault payload envelope", {
      code: "VAULT_CORRUPTED_PAYLOAD",
    });
  }

  // Re-validate strictly on every read & export so forbidden fields/secrets can never escape
  return validateVaultItem((parsed as { item: unknown }).item);
}

function rowToEnvelope(row: EmergencyItemDbRow): Envelope {
  return {
    keyId: row.key_id,
    version: Number(row.dek_version),
    nonce: new Uint8Array(row.nonce),
    tag: new Uint8Array(row.tag),
    ciphertext: new Uint8Array(row.ciphertext),
  };
}

function rowToScope(row: EmergencyItemDbRow): Scope {
  return {
    workspace_id: row.workspace_id,
    scope_id: row.scope_id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

async function resolveEmergencyWritableScope(
  tx: Tx,
  ctx: Ctx,
  visibility: Visibility,
): Promise<Scope> {
  const res = await tx.client.query<{
    id: string;
    owner_user_id: string;
    visibility: Visibility;
  }>(
    visibility === "private"
      ? `SELECT id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid
           AND visibility = 'private'
           AND owner_user_id = $2::uuid
         LIMIT 1`
      : `SELECT id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid
           AND visibility = 'shared'
         LIMIT 1`,
    visibility === "private"
      ? [ctx.workspace_id, ctx.user_id]
      : [ctx.workspace_id],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError(`Writable ${visibility} scope not found`, {
      code: "SCOPE_NOT_FOUND",
    });
  }
  return {
    workspace_id: ctx.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

async function openEmergencyRow(
  tx: Tx,
  row: EmergencyItemDbRow,
  keyring?: KekKeyring,
): Promise<EmergencyVaultItemDto> {
  const scope = rowToScope(row);
  const plaintext = await open(tx, scope, row.id, rowToEnvelope(row), {
    ...(keyring ? { keyring } : {}),
  });
  try {
    const validated = decodeAndValidateVaultItem(plaintext);
    if (validated.section !== row.section) {
      throw new ValidationError(
        "Emergency Vault item section does not match sealed payload",
        { code: "VAULT_SECTION_MISMATCH" },
      );
    }
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      scopeId: row.scope_id,
      ownerUserId: row.owner_user_id,
      visibility: row.visibility,
      section: validated.section,
      label: validated.label,
      contact: validated.contact,
      instruction: validated.instruction,
      last4: validated.last4,
      location: validated.location,
      publicAddress: validated.publicAddress,
      ...(validated.network !== undefined ? { network: validated.network } : {}),
      reviewOn: toIsoDayOrNull(row.review_on),
      createdAt: toIsoInstant(row.created_at),
      updatedAt: toIsoInstant(row.updated_at),
      revision: String(row.revision),
    };
  } finally {
    plaintext.fill(0);
  }
}

async function readScopeWealthRevisionSum(
  tx: Tx,
  scopeIds: readonly Id[],
): Promise<bigint> {
  if (scopeIds.length === 0) return 0n;
  const res = await tx.client.query<{ rev_sum: string }>(
    `SELECT (
       COALESCE((SELECT SUM(revision) FROM public.accounts WHERE scope_id = ANY($1::uuid[])), 0)
       + COALESCE((SELECT SUM(revision) FROM public.bond_positions WHERE scope_id = ANY($1::uuid[])), 0)
       + COALESCE((SELECT SUM(revision) FROM public.crypto_manual_positions WHERE scope_id = ANY($1::uuid[])), 0)
     )::text AS rev_sum`,
    [scopeIds],
  );
  return BigInt(res.rows[0]?.rev_sum ?? "0");
}

/**
 * M3v2-50 public contract: validates a controlled Emergency Vault item, seals
 * it under its own record ID with `vault.ts` AES-256-GCM envelope encryption,
 * and stores it in `public.emergency_items` inside the active scoped tx.
 */
export async function saveVaultItem(
  tx: Tx,
  scope: Scope,
  item: VaultItem,
  options: SaveVaultItemOptions = {},
): Promise<Id> {
  const validated = validateVaultItem(item);
  const reviewOn =
    options.reviewOn !== undefined && options.reviewOn !== null
      ? assertIsoDay(options.reviewOn)
      : null;

  const id = crypto.randomUUID();
  const plaintext = encodeVaultItem(validated);
  let envelope: Envelope;
  try {
    envelope = await seal(tx, scope, id, plaintext, {
      ...(options.keyring ? { keyring: options.keyring } : {}),
    });
  } finally {
    plaintext.fill(0);
  }

  const wealthWatermark = await readScopeWealthRevisionSum(tx, [scope.scope_id]);

  await tx.client.query(
    `INSERT INTO public.emergency_items (
       id, workspace_id, scope_id, owner_user_id, visibility,
       section, key_id, dek_version, nonce, tag, ciphertext, review_on,
       wealth_revision_watermark
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
       $6::text, $7::uuid, $8::integer, $9::bytea, $10::bytea, $11::bytea, $12::date,
       $13::bigint
     )`,
    [
      id,
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      validated.section,
      envelope.keyId,
      envelope.version,
      Buffer.from(envelope.nonce),
      Buffer.from(envelope.tag),
      Buffer.from(envelope.ciphertext),
      reviewOn,
      wealthWatermark.toString(10),
    ],
  );

  return id;
}

export async function loadEmergencyItemById(
  tx: Tx,
  itemId: Id,
  options: { readonly keyring?: KekKeyring } = {},
): Promise<EmergencyVaultItemDto> {
  const res = await tx.client.query<EmergencyItemDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            section, key_id, dek_version, nonce, tag, ciphertext,
            review_on, created_at, updated_at, revision::text AS revision
     FROM public.emergency_items
     WHERE id = $1::uuid
     LIMIT 1`,
    [itemId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Emergency Vault item not found", {
      code: "NOT_FOUND",
    });
  }
  return openEmergencyRow(tx, row, options.keyring);
}

export async function updateVaultItem(
  tx: Tx,
  itemId: Id,
  patch: UpdateEmergencyVaultItemBodyDto,
  options: UpdateVaultItemOptions = {},
): Promise<EmergencyVaultItemDto> {
  const res = await tx.client.query<EmergencyItemDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            section, key_id, dek_version, nonce, tag, ciphertext,
            review_on, created_at, updated_at, revision::text AS revision
     FROM public.emergency_items
     WHERE id = $1::uuid
     FOR UPDATE`,
    [itemId],
  );
  const existingRow = res.rows[0];
  if (!existingRow) {
    throw new NotFoundError("Emergency Vault item not found", {
      code: "NOT_FOUND",
    });
  }

  if (
    patch.expectedRevision !== undefined &&
    BigInt(patch.expectedRevision) !== BigInt(existingRow.revision)
  ) {
    throw new ConflictError("Emergency Vault item revision conflict", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: patch.expectedRevision,
        actualRevision: existingRow.revision,
      },
    });
  }

  const existing = await openEmergencyRow(tx, existingRow, options.keyring);
  const mergedRaw: Record<string, unknown> = {
    section: patch.section ?? existing.section,
    label: patch.label ?? existing.label,
    contact: patch.contact !== undefined ? patch.contact : existing.contact,
    instruction:
      patch.instruction !== undefined ? patch.instruction : existing.instruction,
    last4: patch.last4 !== undefined ? patch.last4 : existing.last4,
    location: patch.location !== undefined ? patch.location : existing.location,
    publicAddress:
      patch.publicAddress !== undefined
        ? patch.publicAddress
        : existing.publicAddress,
    ...(patch.network !== undefined
      ? { network: patch.network }
      : existing.network !== undefined
        ? { network: existing.network }
        : {}),
  };

  // Validate full merged item BEFORE touching the database
  const validated = validateVaultItem(mergedRaw);
  const nextReviewOn =
    patch.reviewOn !== undefined
      ? patch.reviewOn !== null
        ? assertIsoDay(patch.reviewOn)
        : null
      : existing.reviewOn;

  const rowScope = rowToScope(existingRow);
  const plaintext = encodeVaultItem(validated);
  let envelope: Envelope;
  try {
    envelope = await seal(tx, rowScope, existingRow.id, plaintext, {
      ...(options.keyring ? { keyring: options.keyring } : {}),
    });
  } finally {
    plaintext.fill(0);
  }

  const wealthWatermark = await readScopeWealthRevisionSum(tx, [
    rowScope.scope_id,
  ]);

  const updatedRes = await tx.client.query<EmergencyItemDbRow>(
    `UPDATE public.emergency_items
     SET section = $2::text,
         key_id = $3::uuid,
         dek_version = $4::integer,
         nonce = $5::bytea,
         tag = $6::bytea,
         ciphertext = $7::bytea,
         review_on = $8::date,
         wealth_revision_watermark = $9::bigint,
         updated_at = now(),
         revision = revision + 1
     WHERE id = $1::uuid
     RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
               section, key_id, dek_version, nonce, tag, ciphertext,
               review_on, created_at, updated_at, revision::text AS revision`,
    [
      existingRow.id,
      validated.section,
      envelope.keyId,
      envelope.version,
      Buffer.from(envelope.nonce),
      Buffer.from(envelope.tag),
      Buffer.from(envelope.ciphertext),
      nextReviewOn,
      wealthWatermark.toString(10),
    ],
  );
  const updatedRow = updatedRes.rows[0];
  if (!updatedRow) {
    throw new NotFoundError("Emergency Vault item not found", {
      code: "NOT_FOUND",
    });
  }

  return openEmergencyRow(tx, updatedRow, options.keyring);
}

/**
 * Reads controlled Emergency Vault items, strictly safe structured inventory
 * references from visible scopes (NEVER raw notes, credentials, seeds, or
 * attachment text), and review reminder status.
 */
export async function listVaultItems(
  tx: Tx,
  _ctx: Ctx,
  options: ListVaultItemsOptions = {},
): Promise<EmergencyVaultListResponseDto> {
  const view: View = options.view ?? DEFAULT_VIEW;
  const scopeIds = await visibleScopes(tx, view);

  const tzRes = await tx.client.query<{ timezone: string }>(
    `SELECT timezone FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1`,
  );
  const today: Day =
    options.asOf !== undefined
      ? assertIsoDay(options.asOf)
      : getTodayInTimeZone(tzRes.rows[0]?.timezone?.trim() || "UTC");

  if (scopeIds.length === 0) {
    return {
      view,
      items: [],
      inventory: {
        banks: [],
        brokers: [],
        bonds: [],
        crypto: [],
        metals: [],
        realEstate: [],
        vehicles: [],
        loans: [],
        policies: [],
      },
      review: {
        needsReview: true,
        reasons: ["empty_vault"],
        nextReviewOn: null,
        lastUpdatedAt: null,
        latestWealthChangeAt: null,
      },
      secretDetectionLimitationNote: VAULT_SECRET_DETECTION_LIMITATION_NOTE,
    };
  }

  const itemRowsRes = await tx.client.query<EmergencyItemDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            section, key_id, dek_version, nonce, tag, ciphertext,
            review_on, created_at, updated_at, revision::text AS revision
     FROM public.emergency_items
     WHERE scope_id = ANY($1::uuid[])
       AND ($2::text IS NULL OR section = $2::text)
     ORDER BY section ASC, created_at ASC, id ASC`,
    [scopeIds, options.section ?? null],
  );

  const items: EmergencyVaultItemDto[] = [];
  for (const row of itemRowsRes.rows) {
    items.push(await openEmergencyRow(tx, row, options.keyring));
  }

  // Controlled structured inventory projections (strictly NO notes, credentials, seeds, or attachment text)
  // Run sequentially on the single scoped transaction client to avoid pg concurrent-query queuing warnings.
  const accountsRes = await tx.client.query<{
    id: string;
    visibility: Visibility;
    name: string;
    kind: string;
    currency: string;
    created_at: Date | string;
  }>(
    `SELECT id, visibility, name, kind, currency, created_at
     FROM public.accounts
     WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
     ORDER BY name ASC, id ASC`,
    [scopeIds],
  );
  const methodsRes = await tx.client.query<{
    id: string;
    account_id: string;
    label: string;
    kind: string;
    last4: string | null;
    created_at: Date | string;
  }>(
    `SELECT id, account_id, label, kind, last4, created_at
     FROM public.payment_methods
     WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
     ORDER BY label ASC, id ASC`,
    [scopeIds],
  );
  const portfoliosRes = await tx.client.query<{
    id: string;
    visibility: Visibility;
    name: string;
    broker_name: string | null;
    tax_wrapper: string;
    currency: string;
    created_at: Date | string;
  }>(
    `SELECT id, visibility, name, broker_name, tax_wrapper, currency, created_at
     FROM public.portfolios
     WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
     ORDER BY name ASC, id ASC`,
    [scopeIds],
  );
  const bondsRes = await tx.client.query<{
    id: string;
    visibility: Visibility;
    series: string;
    units: number;
    bought_on: Date | string;
    created_at: Date | string;
  }>(
    `SELECT id, visibility, series, units, bought_on, created_at
     FROM public.bond_positions
     WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL AND redeemed_on IS NULL
     ORDER BY series ASC, bought_on ASC, id ASC`,
    [scopeIds],
  );
  const cryptoAddrRes = await tx.client.query<{
    id: string;
    visibility: Visibility;
    chain: string;
    label: string;
    created_at: Date | string;
  }>(
    `SELECT id, visibility, chain, label, created_at
     FROM public.crypto_addresses
     WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
     ORDER BY chain ASC, label ASC, id ASC`,
    [scopeIds],
  );
  const cryptoManualRes = await tx.client.query<{
    id: string;
    visibility: Visibility;
    chain: string;
    symbol: string;
    created_at: Date | string;
  }>(
    `SELECT id, visibility, chain, symbol, created_at
     FROM public.crypto_manual_positions
     WHERE scope_id = ANY($1::uuid[])
     ORDER BY chain ASC, symbol ASC, id ASC`,
    [scopeIds],
  );
  const metalsRes = await tx.client.query<{
    id: string;
    visibility: Visibility;
    metal_code: string;
    name: string;
    form: string;
    units: number;
    created_at: Date | string;
  }>(
    `SELECT id, visibility, metal_code, name, form, units, created_at
     FROM public.metal_lots
     WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
     ORDER BY metal_code ASC, name ASC, id ASC`,
    [scopeIds],
  );
  const propertiesRes = await tx.client.query<{
    id: string;
    visibility: Visibility;
    asset_kind: "real_estate" | "vehicle";
    name: string;
    currency: string;
    created_at: Date | string;
  }>(
    `SELECT id, visibility, asset_kind, name, currency, created_at
     FROM public.properties
     WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
     ORDER BY name ASC, id ASC`,
    [scopeIds],
  );
  const loansRes = await tx.client.query<{
    id: string;
    visibility: Visibility;
    name: string;
    lender: string | null;
    loan_kind: string;
    currency: string;
    created_at: Date | string;
  }>(
    `SELECT id, visibility, name, lender, loan_kind, currency, created_at
     FROM public.loans
     WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
     ORDER BY name ASC, id ASC`,
    [scopeIds],
  );
  const contractsRes = await tx.client.query<{
    id: string;
    visibility: Visibility;
    name: string;
    kind: string;
    provider: string | null;
    policy_number: string | null;
    ends_on: Date | string | null;
    created_at: Date | string;
  }>(
    `SELECT id, visibility, name, kind, provider, policy_number, ends_on, created_at
     FROM public.contracts
     WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
     ORDER BY name ASC, id ASC`,
    [scopeIds],
  );
  const allItemsMetaRes = await tx.client.query<{
    scope_id: string;
    review_on: Date | string | null;
    updated_at: Date | string;
    wealth_revision_watermark: string;
  }>(
    `SELECT scope_id, review_on, updated_at, wealth_revision_watermark::text AS wealth_revision_watermark
     FROM public.emergency_items
     WHERE scope_id = ANY($1::uuid[])`,
    [scopeIds],
  );

  const methodsByAccount = new Map<
    string,
    Array<{ id: string; label: string; kind: string; last4: string | null }>
  >();
  for (const m of methodsRes.rows) {
    const arr = methodsByAccount.get(m.account_id) ?? [];
    arr.push({
      id: m.id,
      label: m.label,
      kind: m.kind,
      last4: m.last4,
    });
    methodsByAccount.set(m.account_id, arr);
  }

  const banks = accountsRes.rows.map((a) => ({
    id: a.id,
    visibility: a.visibility,
    name: a.name,
    kind: a.kind,
    currency: a.currency,
    paymentMethods: methodsByAccount.get(a.id) ?? [],
  }));

  const brokers = portfoliosRes.rows.map((p) => ({
    id: p.id,
    visibility: p.visibility,
    name: p.name,
    brokerName: p.broker_name,
    taxWrapper: p.tax_wrapper,
    currency: p.currency,
  }));

  const bonds = bondsRes.rows.map((b) => ({
    id: b.id,
    visibility: b.visibility,
    series: b.series,
    units: Number(b.units),
    boughtOn: toIsoDayOrNull(b.bought_on)!,
  }));

  const cryptoItems = [
    ...cryptoAddrRes.rows.map((c) => ({
      id: c.id,
      visibility: c.visibility,
      chain: c.chain,
      label: c.label,
      hasPublicAddress: true,
    })),
    ...cryptoManualRes.rows.map((c) => ({
      id: c.id,
      visibility: c.visibility,
      chain: c.chain,
      label: c.symbol,
      hasPublicAddress: false,
    })),
  ];

  const metals = metalsRes.rows.map((m) => ({
    id: m.id,
    visibility: m.visibility,
    metalCode: m.metal_code,
    name: m.name,
    form: m.form,
    units: Number(m.units),
  }));

  const realEstate = propertiesRes.rows
    .filter((p) => p.asset_kind === "real_estate")
    .map((p) => ({
      id: p.id,
      visibility: p.visibility,
      assetKind: p.asset_kind,
      name: p.name,
      currency: p.currency,
    }));

  const vehicles = propertiesRes.rows
    .filter((p) => p.asset_kind === "vehicle")
    .map((p) => ({
      id: p.id,
      visibility: p.visibility,
      assetKind: p.asset_kind,
      name: p.name,
      currency: p.currency,
    }));

  const loans = loansRes.rows.map((l) => ({
    id: l.id,
    visibility: l.visibility,
    name: l.name,
    lender: l.lender,
    loanKind: l.loan_kind,
    currency: l.currency,
  }));

  const policies = contractsRes.rows.map((c) => ({
    id: c.id,
    visibility: c.visibility,
    name: c.name,
    kind: c.kind,
    provider: c.provider,
    policyNumber: c.policy_number,
    endsOn: toIsoDayOrNull(c.ends_on),
  }));

  // Compute review reminder state from due review dates and latest wealth mutations
  // across BOTH active and archived/disposed rows (created, updated, archived, closed, redeemed, disposed).
  const wealthMutationRes = await tx.client.query<{ latest_at: Date | string | null }>(
    `SELECT MAX(ts) AS latest_at FROM (
       SELECT GREATEST(created_at, archived_at) AS ts FROM public.accounts WHERE scope_id = ANY($1::uuid[])
       UNION ALL
       SELECT GREATEST(created_at, updated_at, archived_at) FROM public.payment_methods WHERE scope_id = ANY($1::uuid[])
       UNION ALL
       SELECT GREATEST(created_at, updated_at, archived_at) FROM public.portfolios WHERE scope_id = ANY($1::uuid[])
       UNION ALL
       SELECT GREATEST(created_at, archived_at, CASE WHEN redeemed_on IS NOT NULL THEN (redeemed_on::timestamp AT TIME ZONE 'UTC') END) FROM public.bond_positions WHERE scope_id = ANY($1::uuid[])
       UNION ALL
       SELECT GREATEST(created_at, updated_at, archived_at) FROM public.crypto_addresses WHERE scope_id = ANY($1::uuid[])
       UNION ALL
       SELECT created_at FROM public.crypto_manual_positions WHERE scope_id = ANY($1::uuid[])
       UNION ALL
       SELECT GREATEST(created_at, updated_at, archived_at) FROM public.metal_lots WHERE scope_id = ANY($1::uuid[])
       UNION ALL
       SELECT GREATEST(created_at, updated_at, archived_at, CASE WHEN disposed_on IS NOT NULL THEN (disposed_on::timestamp AT TIME ZONE 'UTC') END) FROM public.properties WHERE scope_id = ANY($1::uuid[])
       UNION ALL
       SELECT GREATEST(created_at, updated_at, closed_at, archived_at) FROM public.loans WHERE scope_id = ANY($1::uuid[])
       UNION ALL
       SELECT GREATEST(created_at, updated_at, archived_at) FROM public.contracts WHERE scope_id = ANY($1::uuid[])
     ) AS wealth_events`,
    [scopeIds],
  );
  let latestWealthMs: number | null = null;
  const rawLatestWealth = wealthMutationRes.rows[0]?.latest_at;
  if (rawLatestWealth !== null && rawLatestWealth !== undefined) {
    const ms = new Date(rawLatestWealth).getTime();
    if (Number.isFinite(ms)) {
      latestWealthMs = ms;
    }
  }

  const maxWatermarkByScope = new Map<string, bigint>();
  let lastUpdatedMs: number | null = null;
  let nextReviewOn: Day | null = null;
  let hasDueReviewDate = false;
  for (const meta of allItemsMetaRes.rows) {
    const ms = new Date(meta.updated_at).getTime();
    if (Number.isFinite(ms) && (lastUpdatedMs === null || ms > lastUpdatedMs)) {
      lastUpdatedMs = ms;
    }
    const wm = BigInt(meta.wealth_revision_watermark);
    const prevWm = maxWatermarkByScope.get(meta.scope_id);
    if (prevWm === undefined || wm > prevWm) {
      maxWatermarkByScope.set(meta.scope_id, wm);
    }
    const revDay = toIsoDayOrNull(meta.review_on);
    if (revDay !== null) {
      if (revDay <= today) {
        hasDueReviewDate = true;
      }
      if (nextReviewOn === null || revDay < nextReviewOn) {
        nextReviewOn = revDay;
      }
    }
  }

  let accountRevisionChanged = false;
  for (const [sid, wm] of maxWatermarkByScope.entries()) {
    const curSum = await readScopeWealthRevisionSum(tx, [sid]);
    if (curSum !== wm) {
      accountRevisionChanged = true;
      break;
    }
  }

  const reasons: Array<"empty_vault" | "review_date_due" | "wealth_changed"> = [];
  if (allItemsMetaRes.rows.length === 0) {
    reasons.push("empty_vault");
  }
  if (hasDueReviewDate) {
    reasons.push("review_date_due");
  }
  if (
    accountRevisionChanged ||
    (latestWealthMs !== null &&
      lastUpdatedMs !== null &&
      latestWealthMs > lastUpdatedMs)
  ) {
    reasons.push("wealth_changed");
  }

  return {
    view,
    items,
    inventory: {
      banks,
      brokers,
      bonds,
      crypto: cryptoItems,
      metals,
      realEstate,
      vehicles,
      loans,
      policies,
    },
    review: {
      needsReview: reasons.length > 0,
      reasons,
      nextReviewOn,
      lastUpdatedAt:
        lastUpdatedMs !== null ? new Date(lastUpdatedMs).toISOString() : null,
      latestWealthChangeAt:
        latestWealthMs !== null ? new Date(latestWealthMs).toISOString() : null,
    },
    secretDetectionLimitationNote: VAULT_SECRET_DETECTION_LIMITATION_NOTE,
  };
}

export interface EmergencyVaultReviewEvaluation {
  readonly scopeId: Id;
  readonly evaluatedAsOf: Day;
  readonly needsReview: boolean;
  readonly reasons: readonly ("empty_vault" | "review_date_due" | "wealth_changed")[];
  readonly dueItemsCount: number;
  readonly nextReviewOn: Day | null;
}

export async function evaluateEmergencyVaultReviewForScope(
  tx: Tx,
  scope: Scope,
  options: { readonly asOf?: Day; readonly auditDb?: AuditDb } = {},
): Promise<EmergencyVaultReviewEvaluation> {
  const tzRes = await tx.client.query<{ timezone: string }>(
    `SELECT timezone FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1`,
  );
  const evaluatedAsOf: Day =
    options.asOf !== undefined
      ? assertIsoDay(options.asOf)
      : getTodayInTimeZone(tzRes.rows[0]?.timezone?.trim() || "UTC");

  const itemsRes = await tx.client.query<{
    review_on: Date | string | null;
    updated_at: Date | string;
    wealth_revision_watermark: string;
  }>(
    `SELECT review_on, updated_at, wealth_revision_watermark::text AS wealth_revision_watermark
     FROM public.emergency_items
     WHERE scope_id = $1::uuid`,
    [scope.scope_id],
  );

  const wealthRes = await tx.client.query<{ latest_at: Date | string | null }>(
    `SELECT MAX(ts) AS latest_at FROM (
       SELECT GREATEST(created_at, archived_at) AS ts FROM public.accounts WHERE scope_id = $1::uuid
       UNION ALL
       SELECT GREATEST(created_at, updated_at, archived_at) FROM public.payment_methods WHERE scope_id = $1::uuid
       UNION ALL
       SELECT GREATEST(created_at, updated_at, archived_at) FROM public.portfolios WHERE scope_id = $1::uuid
       UNION ALL
       SELECT GREATEST(created_at, archived_at, CASE WHEN redeemed_on IS NOT NULL THEN (redeemed_on::timestamp AT TIME ZONE 'UTC') END) FROM public.bond_positions WHERE scope_id = $1::uuid
       UNION ALL
       SELECT GREATEST(created_at, updated_at, archived_at) FROM public.crypto_addresses WHERE scope_id = $1::uuid
       UNION ALL
       SELECT created_at FROM public.crypto_manual_positions WHERE scope_id = $1::uuid
       UNION ALL
       SELECT GREATEST(created_at, updated_at, archived_at) FROM public.metal_lots WHERE scope_id = $1::uuid
       UNION ALL
       SELECT GREATEST(created_at, updated_at, archived_at, CASE WHEN disposed_on IS NOT NULL THEN (disposed_on::timestamp AT TIME ZONE 'UTC') END) FROM public.properties WHERE scope_id = $1::uuid
       UNION ALL
       SELECT GREATEST(created_at, updated_at, closed_at, archived_at) FROM public.loans WHERE scope_id = $1::uuid
       UNION ALL
       SELECT GREATEST(created_at, updated_at, archived_at) FROM public.contracts WHERE scope_id = $1::uuid
     ) AS wealth_events`,
    [scope.scope_id],
  );

  let lastUpdatedMs: number | null = null;
  let maxWatermark: bigint | null = null;
  let nextReviewOn: Day | null = null;
  let dueItemsCount = 0;
  for (const row of itemsRes.rows) {
    const ms = new Date(row.updated_at).getTime();
    if (Number.isFinite(ms) && (lastUpdatedMs === null || ms > lastUpdatedMs)) {
      lastUpdatedMs = ms;
    }
    const wm = BigInt(row.wealth_revision_watermark);
    if (maxWatermark === null || wm > maxWatermark) {
      maxWatermark = wm;
    }
    const revDay = toIsoDayOrNull(row.review_on);
    if (revDay !== null) {
      if (revDay <= evaluatedAsOf) dueItemsCount += 1;
      if (nextReviewOn === null || revDay < nextReviewOn) nextReviewOn = revDay;
    }
  }

  const currentRevSum = await readScopeWealthRevisionSum(tx, [scope.scope_id]);
  const revisionDrifted =
    maxWatermark !== null && currentRevSum !== maxWatermark;

  let latestWealthMs: number | null = null;
  const rawWealth = wealthRes.rows[0]?.latest_at;
  if (rawWealth !== null && rawWealth !== undefined) {
    const ms = new Date(rawWealth).getTime();
    if (Number.isFinite(ms)) latestWealthMs = ms;
  }

  const reasons: Array<"empty_vault" | "review_date_due" | "wealth_changed"> = [];
  if (itemsRes.rows.length === 0) reasons.push("empty_vault");
  if (dueItemsCount > 0) reasons.push("review_date_due");
  if (
    revisionDrifted ||
    (latestWealthMs !== null &&
      lastUpdatedMs !== null &&
      latestWealthMs > lastUpdatedMs)
  ) {
    reasons.push("wealth_changed");
  }

  const result: EmergencyVaultReviewEvaluation = {
    scopeId: scope.scope_id,
    evaluatedAsOf,
    needsReview: reasons.length > 0,
    reasons,
    dueItemsCount,
    nextReviewOn,
  };

  if (options.auditDb) {
    await audit(
      {
        actor: scope.owner_user_id,
        action: result.needsReview
          ? AUDIT_ACTIONS.EMERGENCY_REVIEW_DUE
          : AUDIT_ACTIONS.EMERGENCY_REVIEW_EVALUATE,
        result: "success",
        ip: null,
        userAgent: null,
        at: new Date().toISOString(),
        scope,
      },
      { db: options.auditDb },
    );
  }

  return result;
}

/**
 * Durable pg-boss background job handler for `emergency_vault.review`.
 * Runs under `tresorium_worker` with module gate & membership epoch verification,
 * computing observable review reminders (due dates + wealth changes) and
 * persisting a content-free audit event when audit DB is attached.
 */
export function createEmergencyVaultReviewJobHandler(
  options: { readonly auditDb?: AuditDb } = {},
): JobHandler<void> {
  return {
    moduleKey: "emergency_vault",
    allowedRoles: ["owner", "member"],
    commit: async (tx, exec) => {
      await evaluateEmergencyVaultReviewForScope(tx, exec.scope, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
      });
    },
  };
}

export function ensureEmergencyVaultReviewJobHandlerRegistered(
  options: { readonly auditDb?: AuditDb } = {},
): void {
  if (!getJobHandler(EMERGENCY_VAULT_REVIEW_JOB_KIND) || options.auditDb) {
    registerJobHandler(
      EMERGENCY_VAULT_REVIEW_JOB_KIND,
      createEmergencyVaultReviewJobHandler(options),
    );
  }
}

interface SealedIdempotencyRecord {
  readonly __sealedVaultReplayV1: {
    readonly scopeId: Id;
    readonly ownerUserId: Id;
    readonly visibility: Visibility;
    readonly keyId: Id;
    readonly version: number;
    readonly nonceB64: string;
    readonly tagB64: string;
    readonly ciphertextB64: string;
  };
}

async function sealVaultItemIdempotencyBody(
  tx: Tx,
  idempotencyRowId: Id,
  body: { readonly item: EmergencyVaultItemDto },
  keyring?: KekKeyring,
): Promise<SealedIdempotencyRecord> {
  const scope: Scope = {
    workspace_id: body.item.workspaceId,
    scope_id: body.item.scopeId,
    owner_user_id: body.item.ownerUserId,
    visibility: body.item.visibility,
  };
  const plaintext = new TextEncoder().encode(JSON.stringify(body));
  try {
    const env = await seal(tx, scope, idempotencyRowId, plaintext, {
      ...(keyring ? { keyring } : {}),
    });
    return {
      __sealedVaultReplayV1: {
        scopeId: scope.scope_id,
        ownerUserId: scope.owner_user_id,
        visibility: scope.visibility,
        keyId: env.keyId,
        version: env.version,
        nonceB64: Buffer.from(env.nonce).toString("base64"),
        tagB64: Buffer.from(env.tag).toString("base64"),
        ciphertextB64: Buffer.from(env.ciphertext).toString("base64"),
      },
    };
  } finally {
    plaintext.fill(0);
  }
}

async function openVaultItemIdempotencyBody(
  tx: Tx,
  ctx: Ctx,
  idempotencyRowId: Id,
  stored: unknown,
  keyring?: KekKeyring,
): Promise<{ readonly item: EmergencyVaultItemDto }> {
  const wrapped = stored as Partial<SealedIdempotencyRecord> | null;
  const meta = wrapped?.__sealedVaultReplayV1;
  if (!meta || typeof meta !== "object") {
    throw new ValidationError("Corrupted encrypted idempotency replay record", {
      code: "VAULT_CORRUPTED_REPLAY",
    });
  }
  const scope: Scope = {
    workspace_id: ctx.workspace_id,
    scope_id: meta.scopeId,
    owner_user_id: meta.ownerUserId,
    visibility: meta.visibility,
  };
  const envelope: Envelope = {
    keyId: meta.keyId,
    version: meta.version,
    nonce: new Uint8Array(Buffer.from(meta.nonceB64, "base64")),
    tag: new Uint8Array(Buffer.from(meta.tagB64, "base64")),
    ciphertext: new Uint8Array(Buffer.from(meta.ciphertextB64, "base64")),
  };
  const plaintext = await open(tx, scope, idempotencyRowId, envelope, {
    ...(keyring ? { keyring } : {}),
  });
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(plaintext),
    ) as { readonly item: EmergencyVaultItemDto };
  } finally {
    plaintext.fill(0);
  }
}

export function registerEmergencyRoutes(
  app: FastifyInstance,
  options: RegisterEmergencyRoutesOptions = {},
): void {
  ensureEmergencyVaultReviewJobHandlerRegistered({
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
  });

  const shouldAudit = options.auditEnabled ?? Boolean(options.auditDb);
  const emitAudit = async (params: {
    actor: Id;
    action: string;
    result: "success" | "denied" | "error";
    ip: string | null;
    userAgent: string | null;
    scope?: Scope | null;
  }) => {
    if (!shouldAudit) return;
    await audit(
      {
        actor: params.actor,
        action: params.action,
        result: params.result,
        ip: params.ip,
        userAgent: params.userAgent,
        at: new Date().toISOString(),
        scope: params.scope ?? null,
      },
      options.auditDb ? { db: options.auditDb } : {},
    );
  };

  registerV1Route(app, {
    method: "GET",
    path: "/emergency/items",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "emergency_vault",
    summary:
      "List visible Emergency Vault continuity entries, controlled asset/institution inventory references, review reminder status, and secret-detection limitation disclosure (session-only)",
    tags: ["emergency-vault"],
    querySchema: ListEmergencyVaultItemsQuerySchema,
    responseSchema: EmergencyVaultListResponseSchema,
    handler: async ({ ctx, query, withScope: runScoped }) => {
      const view = parseViewParam(query.view);
      const section =
        query.section && isEmergencySection(query.section)
          ? query.section
          : undefined;
      const body = await runScoped((tx) =>
        listVaultItems(tx, ctx, {
          view,
          ...(section ? { section } : {}),
          ...(options.keyring ? { keyring: options.keyring } : {}),
        }),
      );
      return { statusCode: 200, body };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/emergency/items",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "emergency_vault",
    idempotent: true,
    summary:
      "Create an encrypted Emergency Vault continuity item with strict §7.2 controlled fields and forbidden-secret rejection (session-only)",
    tags: ["emergency-vault"],
    bodySchema: CreateEmergencyVaultItemBodySchema,
    responseSchema: EmergencyVaultItemResponseSchema,
    storeIdempotencyResponse: ({ tx, idempotencyRowId, body }) =>
      sealVaultItemIdempotencyBody(tx, idempotencyRowId, body, options.keyring),
    restoreIdempotencyResponse: ({ tx, ctx, idempotencyRowId, stored }) =>
      openVaultItemIdempotencyBody(
        tx,
        ctx,
        idempotencyRowId,
        stored,
        options.keyring,
      ),
    handler: async ({ request, ctx, body, tx }) => {
      const dto = body as CreateEmergencyVaultItemBodyDto;
      const targetVisibility: Visibility = dto.visibility ?? "private";
      const scope = await resolveEmergencyWritableScope(
        tx!,
        ctx,
        targetVisibility,
      );

      const vaultItem: VaultItem = validateVaultItem({
        section: dto.section,
        label: dto.label,
        contact: dto.contact ?? null,
        instruction: dto.instruction ?? null,
        last4: dto.last4 ?? null,
        location: dto.location ?? null,
        publicAddress: dto.publicAddress ?? null,
        ...(dto.network !== undefined ? { network: dto.network } : {}),
      });

      const id = await saveVaultItem(tx!, scope, vaultItem, {
        ...(options.keyring ? { keyring: options.keyring } : {}),
        ...(dto.reviewOn !== undefined ? { reviewOn: dto.reviewOn } : {}),
      });
      await syncEmergencyVaultReviewSchedule(tx!, { enabled: true });

      const item = await loadEmergencyItemById(tx!, id, {
        ...(options.keyring ? { keyring: options.keyring } : {}),
      });

      await emitAudit({
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.EMERGENCY_ITEM_CREATE,
        result: "success",
        ip: sanitizeAuditIp(request.ip),
        userAgent: sanitizeAuditUserAgent(request.headers["user-agent"]),
        scope,
      });

      return { statusCode: 201, body: { item } };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/emergency/items/:id",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "emergency_vault",
    idempotent: true,
    summary:
      "Update an existing Emergency Vault continuity item with full secret re-validation, optimistic revision check, and envelope re-sealing (session-only)",
    tags: ["emergency-vault"],
    paramsSchema: EmergencyVaultItemIdParamsSchema,
    bodySchema: UpdateEmergencyVaultItemBodySchema,
    responseSchema: EmergencyVaultItemResponseSchema,
    storeIdempotencyResponse: ({ tx, idempotencyRowId, body }) =>
      sealVaultItemIdempotencyBody(tx, idempotencyRowId, body, options.keyring),
    restoreIdempotencyResponse: ({ tx, ctx, idempotencyRowId, stored }) =>
      openVaultItemIdempotencyBody(
        tx,
        ctx,
        idempotencyRowId,
        stored,
        options.keyring,
      ),
    handler: async ({ request, ctx, params, body, tx }) => {
      const item = await updateVaultItem(
        tx!,
        params.id,
        body as UpdateEmergencyVaultItemBodyDto,
        {
          ...(options.keyring ? { keyring: options.keyring } : {}),
        },
      );

      await emitAudit({
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.EMERGENCY_ITEM_UPDATE,
        result: "success",
        ip: sanitizeAuditIp(request.ip),
        userAgent: sanitizeAuditUserAgent(request.headers["user-agent"]),
        scope: {
          workspace_id: item.workspaceId,
          scope_id: item.scopeId,
          owner_user_id: item.ownerUserId,
          visibility: item.visibility,
        },
      });

      return { statusCode: 200, body: { item } };
    },
  });
}
