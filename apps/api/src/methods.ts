import {
  CreatePaymentMethodBodySchema,
  type ListPaymentMethodsQueryDto,
  ListPaymentMethodsQuerySchema,
  type ListPaymentMethodsResponseDto,
  ListPaymentMethodsResponseSchema,
  type PaymentMethodDto,
  PaymentMethodIdParamsSchema,
  PaymentMethodResponseSchema,
  type UpdatePaymentMethodBodyDto,
  UpdatePaymentMethodBodySchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertNoForbiddenCardKeys,
  ConflictError,
  type Day,
  enabled,
  ForbiddenError,
  type Id,
  isMethodExpired,
  isPaymentMethodKind,
  isRole,
  isUuid,
  lastDayOfExpiryMonth,
  NotFoundError,
  normalizeCurrency,
  type PaymentMethodKind,
  type Role,
  type Scope,
  ValidationError,
  type View,
  type Visibility,
  validateAsciiLast4,
  validateExpiryMonth,
  type WorkspaceKind,
} from "@tresorium/core";
import { assertScope, type Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export { isMethodExpired, lastDayOfExpiryMonth };

export interface MethodInput {
  readonly id?: Id;
  readonly label: string;
  readonly accountId: Id;
  readonly kind: PaymentMethodKind;
  readonly ownerId: Id;
  readonly last4?: string | null;
  readonly expiryMonth?: string | null;
  readonly expectedRevision?: bigint;
}

const ALLOWED_METHOD_INPUT_KEYS: ReadonlySet<string> = new Set([
  "id",
  "label",
  "accountId",
  "kind",
  "ownerId",
  "last4",
  "expiryMonth",
  "expectedRevision",
]);

interface WorkspaceMeta {
  readonly kind: WorkspaceKind;
  readonly timezone: string;
}

interface CallerContext {
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly role: Role;
}

interface PaymentMethodJoinedRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly account_id: string;
  readonly account_name: string;
  readonly account_currency: string;
  readonly holder_user_id: string;
  readonly label: string;
  readonly kind: PaymentMethodKind;
  readonly last4: string | null;
  readonly expiry_month: string | null;
  readonly linked_tx_count: string;
  readonly linked_sub_count: string;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

async function getWorkspaceMeta(tx: Tx): Promise<WorkspaceMeta> {
  const res = await tx.client.query<{
    kind: WorkspaceKind;
    timezone: string;
  }>(
    `SELECT kind, timezone
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return {
    kind: row.kind,
    timezone: row.timezone,
  };
}

async function readCallerContext(tx: Tx): Promise<CallerContext> {
  const res = await tx.client.query<{
    workspace_id: string | null;
    user_id: string | null;
    role: string | null;
  }>(
    `SELECT
       app_rls.ctx_workspace_id()::text AS workspace_id,
       app_rls.ctx_user_id()::text AS user_id,
       app_rls.ctx_role() AS role`,
  );
  const row = res.rows[0];
  if (
    !row?.workspace_id ||
    !row.user_id ||
    !row.role ||
    !isUuid(row.workspace_id) ||
    !isUuid(row.user_id) ||
    !isRole(row.role)
  ) {
    throw new ForbiddenError("Invalid active workspace scope context", {
      code: "FORBIDDEN_SCOPE_CONTEXT",
    });
  }
  return {
    workspaceId: row.workspace_id,
    userId: row.user_id,
    role: row.role,
  };
}

async function assertWriterRole(tx: Tx): Promise<CallerContext> {
  const caller = await readCallerContext(tx);
  if (caller.role !== "owner" && caller.role !== "member") {
    throw new ForbiddenError(
      "Viewers cannot create, modify, or archive payment methods",
      { code: "FORBIDDEN" },
    );
  }
  return caller;
}

function mapPaymentMethodDto(
  row: PaymentMethodJoinedRow,
  asOfDay: Day,
): PaymentMethodDto {
  const expiryMonth = row.expiry_month;
  const validThrough = expiryMonth ? lastDayOfExpiryMonth(expiryMonth) : null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    accountId: row.account_id,
    accountName: row.account_name,
    accountCurrency: normalizeCurrency(row.account_currency),
    ownerId: row.holder_user_id,
    label: row.label,
    kind: row.kind,
    last4: row.last4,
    expiryMonth,
    validThrough,
    isExpired: isMethodExpired(expiryMonth, asOfDay),
    linkedTransactionCount: Number.parseInt(row.linked_tx_count, 10) || 0,
    linkedSubscriptionCount: Number.parseInt(row.linked_sub_count, 10) || 0,
    archivedAt: row.archived_at ? toIsoInstant(row.archived_at) : null,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

/**
 * M2-07 domain contract: creates or updates/re-links a payment method inside
 * an active RLS-scoped transaction.
 *
 * Security & Domain Invariants:
 * - Rejects forbidden card secret keys (PAN, CVV/CVC, PIN, track data) and
 *   unknown keys BEFORE any DB query or logging (`422`).
 * - Rejects PAN-like 13–19 digit sequences (including Unicode digits) and
 *   CVV/CVC/PIN patterns in `label` (`422 CARD_SECRET_FORBIDDEN`).
 * - Enforces strictly 4 ASCII digits (`^[0-9]{4}$`, preserving leading zeros
 *   such as `"0042"`) for `physical`/`virtual` cards; optional for other kinds.
 * - Enforces active `subscriptions_cards` module (`403 MODULE_DISABLED`) and
 *   writer role (`owner` / `member`).
 * - Enforces exact same `(workspace_id, scope_id, owner_user_id, visibility)`
 *   matching between method and linked account via `assertScope` and DB FK.
 * - Re-linking `accountId` within the same scope preserves all linked
 *   historical transactions and subscriptions untouched.
 */
export async function saveMethod(tx: Tx, input: MethodInput): Promise<Id> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError("Payment method payload must be an object", {
      code: "VALIDATION_ERROR",
    });
  }

  // 1. Reject forbidden secret keys and unknown keys BEFORE touching DB or logs
  assertNoForbiddenCardKeys(input, ALLOWED_METHOD_INPUT_KEYS);

  // 2. Validate field formats and reject PAN/CVV/PIN sequences
  if (typeof input.label !== "string") {
    throw new ValidationError("Payment method label is required", {
      code: "INVALID_LABEL",
    });
  }
  const label = input.label.trim();
  if (label.length === 0 || label.length > 120) {
    throw new ValidationError(
      "Payment method label must be between 1 and 120 characters",
      { code: "INVALID_LABEL" },
    );
  }
  assertNoCardSecretsInText(label, "label");

  if (!isPaymentMethodKind(input.kind)) {
    throw new ValidationError("Invalid payment method kind", {
      code: "INVALID_METHOD_KIND",
    });
  }
  const kind = input.kind;
  const last4 = validateAsciiLast4(input.last4, kind);
  const expiryMonth = validateExpiryMonth(input.expiryMonth);

  if (!isUuid(input.accountId)) {
    throw new ValidationError("Invalid accountId: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  if (!isUuid(input.ownerId)) {
    throw new ValidationError("Invalid ownerId: expected UUID", {
      code: "INVALID_METHOD_OWNER",
    });
  }
  if (input.id !== undefined && !isUuid(input.id)) {
    throw new ValidationError("Invalid payment method id: expected UUID", {
      code: "INVALID_METHOD_ID",
    });
  }

  // 3. Enforce writer role and subscriptions_cards module gate
  await assertWriterRole(tx);
  const moduleIsEnabled = await enabled(tx, "subscriptions_cards");
  if (!moduleIsEnabled) {
    throw new ForbiddenError(
      "Module 'subscriptions_cards' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }

  // 4. Resolve and lock target account in active RLS visibility
  const accRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    archived_at: Date | string | null;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       archived_at
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1
     FOR SHARE`,
    [input.accountId],
  );
  const acc = accRes.rows[0];
  if (!acc) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (acc.archived_at !== null) {
    throw new ConflictError("Cannot link a payment method to an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }

  const targetScope: Scope = {
    workspace_id: acc.workspace_id,
    scope_id: acc.scope_id,
    owner_user_id: acc.owner_user_id,
    visibility: acc.visibility,
  };
  await assertScope(tx, targetScope);

  // 5. Enforce holder consistency: private scope holder must equal scope owner;
  //    holder must be an active member of the workspace.
  if (
    targetScope.visibility === "private" &&
    input.ownerId !== targetScope.owner_user_id
  ) {
    throw new ValidationError(
      "Private payment method ownerId must match the private scope owner",
      { code: "INVALID_METHOD_OWNER" },
    );
  }

  const memberRes = await tx.client.query<{ user_id: string }>(
    `SELECT user_id
     FROM public.memberships
     WHERE workspace_id = $1::uuid
       AND user_id = $2::uuid
       AND status = 'active'
     LIMIT 1`,
    [targetScope.workspace_id, input.ownerId],
  );
  if (memberRes.rows.length === 0) {
    throw new ValidationError(
      "Payment method ownerId must be an active workspace member",
      { code: "INVALID_METHOD_OWNER" },
    );
  }

  // 6. Insert new payment method or update/re-link existing method within the exact same scope
  if (input.id === undefined) {
    const ins = await tx.client.query<{ id: string }>(
      `INSERT INTO public.payment_methods (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         account_id,
         holder_user_id,
         label,
         kind,
         last4,
         expiry_month
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::uuid,
         $6::uuid,
         $7::text,
         $8::text,
         $9::text,
         $10::text
       )
       RETURNING id`,
      [
        targetScope.workspace_id,
        targetScope.scope_id,
        targetScope.owner_user_id,
        targetScope.visibility,
        acc.id,
        input.ownerId,
        label,
        kind,
        last4,
        expiryMonth,
      ],
    );
    return ins.rows[0]!.id;
  }

  const existingRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    expiry_month: string | null;
    archived_at: Date | string | null;
    revision: string;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       expiry_month,
       archived_at,
       revision::text AS revision
     FROM public.payment_methods
     WHERE id = $1::uuid
     FOR UPDATE`,
    [input.id],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Payment method not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (
    input.expectedRevision !== undefined &&
    BigInt(existing.revision) !== input.expectedRevision
  ) {
    throw new ConflictError("Payment method was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.expectedRevision.toString(10),
        currentRevision: existing.revision,
      },
    });
  }

  if (existing.archived_at !== null) {
    throw new ConflictError("Cannot edit an archived payment method", {
      code: "PAYMENT_METHOD_ARCHIVED",
    });
  }

  if (
    existing.workspace_id !== targetScope.workspace_id ||
    existing.scope_id !== targetScope.scope_id ||
    existing.owner_user_id !== targetScope.owner_user_id ||
    existing.visibility !== targetScope.visibility
  ) {
    throw new ValidationError(
      "Payment method can only be linked to an account in the exact same scope",
      { code: "SCOPE_MISMATCH" },
    );
  }

  await tx.client.query(
    `UPDATE public.payment_methods
     SET account_id = $4::uuid,
         holder_user_id = $5::uuid,
         label = $6::text,
         kind = $7::text,
         last4 = $8::text,
         expiry_month = $9::text,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [
      existing.workspace_id,
      existing.scope_id,
      existing.id,
      acc.id,
      input.ownerId,
      label,
      kind,
      last4,
      expiryMonth,
    ],
  );

  if (existing.expiry_month !== expiryMonth) {
    await tx.client.query(
      `UPDATE public.subscription_alerts
       SET status = 'cancelled',
           cancelled_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND payment_method_id = $3::uuid
         AND alert_kind = 'card_expiry'
         AND status = 'pending'`,
      [existing.workspace_id, existing.scope_id, existing.id],
    );
  }

  return existing.id;
}

export async function loadPaymentMethodDtoById(
  tx: Tx,
  methodId: Id,
  asOfDay?: Day,
): Promise<PaymentMethodDto> {
  const meta = await getWorkspaceMeta(tx);
  const resolvedDay = asOfDay
    ? assertIsoDay(asOfDay)
    : getTodayInTimeZone(meta.timezone);

  const res = await tx.client.query<PaymentMethodJoinedRow>(
    `SELECT
       pm.id,
       pm.workspace_id,
       pm.scope_id,
       pm.owner_user_id,
       pm.visibility,
       pm.account_id,
       a.name AS account_name,
       a.currency AS account_currency,
       pm.holder_user_id,
       pm.label,
       pm.kind,
       pm.last4,
       pm.expiry_month,
       (
         SELECT COUNT(*)::text
         FROM public.transactions AS t
         WHERE t.workspace_id = pm.workspace_id
           AND t.scope_id = pm.scope_id
           AND t.payment_method_id = pm.id
       ) AS linked_tx_count,
       (
         SELECT COUNT(*)::text
         FROM public.subscriptions AS s
         WHERE s.workspace_id = pm.workspace_id
           AND s.scope_id = pm.scope_id
           AND s.payment_method_id = pm.id
           AND s.status <> 'cancelled'
       ) AS linked_sub_count,
       pm.archived_at,
       pm.created_at,
       pm.updated_at,
       pm.revision::text AS revision
     FROM public.payment_methods AS pm
     JOIN public.accounts AS a
       ON a.workspace_id = pm.workspace_id
      AND a.scope_id = pm.scope_id
      AND a.id = pm.account_id
     WHERE pm.id = $1::uuid
     LIMIT 1`,
    [methodId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Payment method not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return mapPaymentMethodDto(row, resolvedDay);
}

export async function listPaymentMethods(
  tx: Tx,
  query: ListPaymentMethodsQueryDto = {},
): Promise<ListPaymentMethodsResponseDto> {
  const meta = await getWorkspaceMeta(tx);
  const day = query.day
    ? assertIsoDay(query.day)
    : getTodayInTimeZone(meta.timezone);
  const view: View = parseViewParam(query.view, "all");
  const includeArchived = query.includeArchived === "true";
  const scopeIds = await visibleScopes(tx, view);
  const moduleEnabled = await enabled(tx, "subscriptions_cards");

  const res = await tx.client.query<PaymentMethodJoinedRow>(
    `SELECT
       pm.id,
       pm.workspace_id,
       pm.scope_id,
       pm.owner_user_id,
       pm.visibility,
       pm.account_id,
       a.name AS account_name,
       a.currency AS account_currency,
       pm.holder_user_id,
       pm.label,
       pm.kind,
       pm.last4,
       pm.expiry_month,
       (
         SELECT COUNT(*)::text
         FROM public.transactions AS t
         WHERE t.workspace_id = pm.workspace_id
           AND t.scope_id = pm.scope_id
           AND t.payment_method_id = pm.id
       ) AS linked_tx_count,
       (
         SELECT COUNT(*)::text
         FROM public.subscriptions AS s
         WHERE s.workspace_id = pm.workspace_id
           AND s.scope_id = pm.scope_id
           AND s.payment_method_id = pm.id
           AND s.status <> 'cancelled'
       ) AS linked_sub_count,
       pm.archived_at,
       pm.created_at,
       pm.updated_at,
       pm.revision::text AS revision
     FROM public.payment_methods AS pm
     JOIN public.accounts AS a
       ON a.workspace_id = pm.workspace_id
      AND a.scope_id = pm.scope_id
      AND a.id = pm.account_id
     WHERE pm.scope_id = ANY($1::uuid[])
       AND ($2::boolean OR pm.archived_at IS NULL)
       AND ($3::uuid IS NULL OR pm.account_id = $3::uuid)
     ORDER BY pm.created_at ASC, pm.id ASC`,
    [scopeIds, includeArchived, query.accountId ?? null],
  );

  return {
    workspaceKind: meta.kind,
    day,
    moduleEnabled,
    paymentMethods: res.rows.map((row) => mapPaymentMethodDto(row, day)),
  };
}

export async function updatePaymentMethod(
  tx: Tx,
  methodId: Id,
  input: UpdatePaymentMethodBodyDto,
): Promise<PaymentMethodDto> {
  if (input.label !== undefined) {
    assertNoCardSecretsInText(input.label, "label");
  }

  // Lock-free read of current fields so saveMethod acquires locks strictly in
  // canonical order: accounts FOR SHARE -> payment_methods FOR UPDATE (with expectedRevision check).
  const existingRes = await tx.client.query<{
    id: string;
    account_id: string;
    holder_user_id: string;
    label: string;
    kind: PaymentMethodKind;
    last4: string | null;
    expiry_month: string | null;
    archived_at: Date | string | null;
    revision: string;
  }>(
    `SELECT
       id,
       account_id,
       holder_user_id,
       label,
       kind,
       last4,
       expiry_month,
       archived_at,
       revision::text AS revision
     FROM public.payment_methods
     WHERE id = $1::uuid
     LIMIT 1`,
    [methodId],
  );
  const current = existingRes.rows[0];
  if (!current) {
    throw new NotFoundError("Payment method not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  await saveMethod(tx, {
    id: current.id,
    label: input.label ?? current.label,
    accountId: input.accountId ?? current.account_id,
    kind: input.kind ?? current.kind,
    ownerId: input.ownerId ?? current.holder_user_id,
    last4: input.last4 !== undefined ? input.last4 : current.last4,
    expiryMonth:
      input.expiryMonth !== undefined
        ? input.expiryMonth
        : current.expiry_month,
    expectedRevision: BigInt(input.revision),
  });

  return loadPaymentMethodDtoById(tx, current.id);
}

export async function setPaymentMethodArchived(
  tx: Tx,
  methodId: Id,
  archived: boolean,
): Promise<PaymentMethodDto> {
  await assertWriterRole(tx);
  if (!archived) {
    const moduleIsEnabled = await enabled(tx, "subscriptions_cards");
    if (!moduleIsEnabled) {
      throw new ForbiddenError(
        "Module 'subscriptions_cards' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
  }

  let expectedAccountId: string | null = null;
  if (!archived) {
    // Canonical lock order: lock-free pre-read of account_id ->
    // accounts FOR SHARE -> payment_methods FOR UPDATE.
    const preReadRes = await tx.client.query<{
      id: string;
      workspace_id: string;
      scope_id: string;
      account_id: string;
    }>(
      `SELECT id, workspace_id, scope_id, account_id
       FROM public.payment_methods
       WHERE id = $1::uuid
       LIMIT 1`,
      [methodId],
    );
    const preRead = preReadRes.rows[0];
    if (!preRead) {
      throw new NotFoundError("Payment method not found in active scope", {
        code: "NOT_FOUND",
      });
    }

    const accRes = await tx.client.query<{
      id: string;
      archived_at: Date | string | null;
    }>(
      `SELECT id, archived_at
       FROM public.accounts
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1
       FOR SHARE`,
      [preRead.workspace_id, preRead.scope_id, preRead.account_id],
    );
    const linkedAccount = accRes.rows[0];
    if (!linkedAccount || linkedAccount.archived_at !== null) {
      throw new ConflictError(
        "Cannot restore a payment method linked to an archived account",
        { code: "ACCOUNT_ARCHIVED" },
      );
    }
    expectedAccountId = preRead.account_id;
  }

  const existingRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    account_id: string;
    archived_at: Date | string | null;
  }>(
    `SELECT id, workspace_id, scope_id, account_id, archived_at
     FROM public.payment_methods
     WHERE id = $1::uuid
     FOR UPDATE`,
    [methodId],
  );
  const current = existingRes.rows[0];
  if (!current) {
    throw new NotFoundError("Payment method not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (expectedAccountId !== null && current.account_id !== expectedAccountId) {
    throw new ConflictError(
      "Payment method account link changed concurrently; retry the request",
      { code: "REVISION_CONFLICT" },
    );
  }

  if (archived && current.archived_at === null) {
    await tx.client.query(
      `UPDATE public.payment_methods
       SET archived_at = now(),
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [current.workspace_id, current.scope_id, current.id],
    );
    await tx.client.query(
      `UPDATE public.subscription_alerts
       SET status = 'cancelled',
           cancelled_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND payment_method_id = $3::uuid
         AND alert_kind = 'card_expiry'
         AND status = 'pending'`,
      [current.workspace_id, current.scope_id, current.id],
    );
  } else if (!archived && current.archived_at !== null) {
    await tx.client.query(
      `UPDATE public.payment_methods
       SET archived_at = NULL,
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [current.workspace_id, current.scope_id, current.id],
    );
  }

  return loadPaymentMethodDtoById(tx, current.id);
}

export function registerPaymentMethodRoutes(app: FastifyInstance): void {
  // Read endpoint: always clean even if subscriptions_cards is later disabled
  registerV1Route(app, {
    method: "GET",
    path: "/payment-methods",
    scope: "read:accounts",
    summary:
      "List visible payment methods (cards, wallets, PayPal, standing orders) in active scope view with end-of-month local expiry status",
    tags: ["payment-methods"],
    querySchema: ListPaymentMethodsQuerySchema,
    responseSchema: ListPaymentMethodsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const result = await runScoped((tx) => listPaymentMethods(tx, query));
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  // Create endpoint: gated behind subscriptions_cards module
  registerV1Route(app, {
    method: "POST",
    path: "/payment-methods",
    scope: "write:accounts",
    moduleKey: "subscriptions_cards",
    summary:
      "Create a payment method strictly rejecting PAN/CVV/PIN and unknown keys while enforcing same-scope account and active holder binding",
    tags: ["payment-methods"],
    bodySchema: CreatePaymentMethodBodySchema,
    responseSchema: PaymentMethodResponseSchema,
    handler: async ({ ctx, body, tx }) => {
      const id = await saveMethod(tx!, {
        label: body.label,
        accountId: body.accountId,
        kind: body.kind,
        ownerId: body.ownerId ?? ctx.user_id,
        last4: body.last4 ?? null,
        expiryMonth: body.expiryMonth ?? null,
      });
      const paymentMethod = await loadPaymentMethodDtoById(tx!, id);
      return {
        statusCode: 201,
        body: { paymentMethod },
      };
    },
  });

  // Update / re-link endpoint: gated behind subscriptions_cards module
  registerV1Route(app, {
    method: "PATCH",
    path: "/payment-methods/:id",
    scope: "write:accounts",
    moduleKey: "subscriptions_cards",
    summary:
      "Update payment method metadata or re-link it to another account in the exact same scope while preserving all historical transactions and subscriptions",
    tags: ["payment-methods"],
    paramsSchema: PaymentMethodIdParamsSchema,
    bodySchema: UpdatePaymentMethodBodySchema,
    responseSchema: PaymentMethodResponseSchema,
    handler: async ({ params, body, tx }) => {
      const paymentMethod = await updatePaymentMethod(tx!, params.id, body);
      return {
        statusCode: 200,
        body: { paymentMethod },
      };
    },
  });

  // Archive endpoint: always clean even if subscriptions_cards is disabled
  registerV1Route(app, {
    method: "POST",
    path: "/payment-methods/:id/archive",
    scope: "write:accounts",
    summary:
      "Archive a payment method while preserving linked history (always available even when subscriptions_cards module is disabled)",
    tags: ["payment-methods"],
    paramsSchema: PaymentMethodIdParamsSchema,
    responseSchema: PaymentMethodResponseSchema,
    handler: async ({ params, tx }) => {
      const paymentMethod = await setPaymentMethodArchived(
        tx!,
        params.id,
        true,
      );
      return {
        statusCode: 200,
        body: { paymentMethod },
      };
    },
  });

  // Unarchive endpoint: gated behind subscriptions_cards module
  registerV1Route(app, {
    method: "POST",
    path: "/payment-methods/:id/unarchive",
    scope: "write:accounts",
    moduleKey: "subscriptions_cards",
    summary:
      "Restore a previously archived payment method when its linked account is active",
    tags: ["payment-methods"],
    paramsSchema: PaymentMethodIdParamsSchema,
    responseSchema: PaymentMethodResponseSchema,
    handler: async ({ params, tx }) => {
      const paymentMethod = await setPaymentMethodArchived(
        tx!,
        params.id,
        false,
      );
      return {
        statusCode: 200,
        body: { paymentMethod },
      };
    },
  });
}
