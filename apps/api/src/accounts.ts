import {
  AccountBalanceQuerySchema,
  AccountBalanceResponseSchema,
  type AccountDto,
  AccountIdParamsSchema,
  AccountOpeningPreviewBodySchema,
  AccountOpeningPreviewResponseSchema,
  AccountResponseSchema,
  type CreateAccountBodyDto,
  CreateAccountBodySchema,
  type ImportOpeningPreviewDto,
  type ImportOpeningPreviewModeDto,
  ListAccountsQuerySchema,
  type ListAccountsResponseDto,
  ListAccountsResponseSchema,
  type OpeningAnchorInputDto,
  type UpdateAccountBodyDto,
  UpdateAccountBodySchema,
} from "@tresorium/contracts";
import {
  type AccountKind,
  type Anchor,
  assertIsoDay,
  assertPgBigInt,
  balance,
  ConflictError,
  type Ctx,
  type Day,
  deriveOpening,
  type Id,
  MoneyOverflowError,
  NotFoundError,
  normalizeCurrency,
  type OpeningState,
  type PostedMovement,
  rebaseOpeningBackwards,
  type Scope,
  ValidationError,
  type View,
  type Visibility,
  type WorkspaceKind,
} from "@tresorium/core";
import { assertScope, type Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import {
  recalculateScopeWealthFromDay,
  resolveCallerCtxFromTx,
} from "./backfill.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

interface WorkspaceMeta {
  readonly kind: WorkspaceKind;
  readonly timezone: string;
}

interface AccountDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly kind: AccountKind;
  readonly currency: string;
  readonly parent_account_id: string | null;
  readonly opening_state: OpeningState;
  readonly opening_balance_minor: string;
  readonly opening_balance_on: string;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface AccountWithBalanceRow extends AccountDbRow {
  readonly balance_minor: string | null;
}

export function parseOpeningAnchorInput(input: OpeningAnchorInputDto): Anchor {
  if (input.kind === "unknown") {
    return { kind: "unknown" };
  }
  return {
    kind: input.kind,
    day: assertIsoDay(input.day),
    minor: assertPgBigInt(BigInt(input.minor), "openingAnchor.minor"),
  };
}

export async function loadPostedAccountMovements(
  tx: Tx,
  params: {
    readonly workspaceId: Id;
    readonly scopeId: Id;
    readonly accountId: Id;
  },
): Promise<PostedMovement[]> {
  const res = await tx.client.query<{
    id: string;
    booked_on: string;
    amount_minor: string;
  }>(
    `SELECT
       id,
       booked_on::text AS booked_on,
       amount_minor::text AS amount_minor
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND account_id = $3::uuid
       AND status = 'posted'
       AND voided_at IS NULL
     ORDER BY booked_on ASC, id ASC`,
    [params.workspaceId, params.scopeId, params.accountId],
  );
  return res.rows.map((r) => ({
    id: r.id,
    day: assertIsoDay(String(r.booked_on).slice(0, 10)),
    minor: assertPgBigInt(BigInt(r.amount_minor), "transactions.amount_minor"),
  }));
}

export function computeOpeningPreview(params: {
  readonly account: {
    readonly currency: string;
    readonly openingState: OpeningState;
    readonly openingBalanceMinor: bigint;
    readonly openingBalanceOn: Day;
    readonly revision: string;
  };
  readonly existingPosted: readonly PostedMovement[];
  readonly newImportMovements: readonly PostedMovement[];
  readonly anchor?: Anchor;
}): ImportOpeningPreviewDto {
  const currency = normalizeCurrency(params.account.currency);
  const currentState = params.account.openingState;
  const currentOn = assertIsoDay(params.account.openingBalanceOn);
  const currentMinor: bigint | null =
    currentState === "unknown"
      ? null
      : assertPgBigInt(
          params.account.openingBalanceMinor,
          "opening_balance_minor",
        );

  const allMovements: PostedMovement[] = [
    ...params.existingPosted,
    ...params.newImportMovements,
  ];
  let firstEntryDay: Day | null = null;
  let lastEntryDay: Day | null = null;
  for (const m of allMovements) {
    if (firstEntryDay === null || m.day < firstEntryDay) {
      firstEntryDay = m.day;
    }
    if (lastEntryDay === null || m.day > lastEntryDay) {
      lastEntryDay = m.day;
    }
  }

  let mode: ImportOpeningPreviewModeDto;
  let proposedState: OpeningState;
  let proposedOn: Day;
  let proposedMinor: bigint | null;
  let anchorDay: Day | null;
  let anchorMinor: bigint | null;
  let existingPostedMinor = 0n;
  let newImportMinor = 0n;
  let deltaMinor = 0n;

  if (params.anchor) {
    const first: Day =
      firstEntryDay ??
      (params.anchor.kind === "unknown" ? currentOn : params.anchor.day);
    const derived = deriveOpening(params.anchor, first, allMovements);
    mode = params.anchor.kind;
    proposedState = params.anchor.kind === "unknown" ? "unknown" : "known";
    proposedOn = derived.on;
    proposedMinor = derived.minor;
    deltaMinor = derived.delta;

    if (params.anchor.kind === "unknown") {
      anchorDay = null;
      anchorMinor = null;
    } else if (params.anchor.kind === "before") {
      anchorDay = params.anchor.day;
      anchorMinor = params.anchor.minor;
    } else {
      anchorDay = params.anchor.day;
      anchorMinor = params.anchor.minor;
      let existingSum = 0n;
      for (const m of params.existingPosted) {
        if (m.day <= anchorDay) existingSum += m.minor;
      }
      let newSum = 0n;
      for (const m of params.newImportMovements) {
        if (m.day <= anchorDay) newSum += m.minor;
      }
      existingPostedMinor = assertPgBigInt(existingSum, "existingPostedMinor");
      newImportMinor = assertPgBigInt(newSum, "newImportMinor");
    }
  } else {
    const rebased = rebaseOpeningBackwards(
      { on: currentOn, minor: currentMinor, state: currentState },
      allMovements,
    );
    proposedState = currentState;
    proposedOn = rebased.on;
    proposedMinor = rebased.minor;
    deltaMinor = rebased.delta;
    anchorDay = currentOn;
    anchorMinor = currentMinor;

    if (rebased.on < currentOn) {
      mode = "rebase_backward";
      if (currentState === "known") {
        let existingSum = 0n;
        for (const m of params.existingPosted) {
          if (m.day < currentOn) existingSum += m.minor;
        }
        let newSum = 0n;
        for (const m of params.newImportMovements) {
          if (m.day < currentOn) newSum += m.minor;
        }
        existingPostedMinor = assertPgBigInt(existingSum, "existingPostedMinor");
        newImportMinor = assertPgBigInt(newSum, "newImportMinor");
      }
    } else {
      mode = "keep";
    }
  }

  const changed =
    proposedState !== currentState ||
    proposedOn !== currentOn ||
    proposedMinor !== currentMinor;

  return {
    accountRevision: BigInt(params.account.revision).toString(10),
    currency,
    mode,
    current: {
      state: currentState,
      on: currentOn,
      minor: currentMinor !== null ? currentMinor.toString(10) : null,
    },
    proposed: {
      state: proposedState,
      on: proposedOn,
      minor: proposedMinor !== null ? proposedMinor.toString(10) : null,
    },
    firstEntryDay,
    lastEntryDay,
    anchorDay,
    equation: {
      currency,
      anchorMinor: anchorMinor !== null ? anchorMinor.toString(10) : null,
      existingPostedMinor: existingPostedMinor.toString(10),
      newImportMinor: newImportMinor.toString(10),
      deltaMinor: deltaMinor.toString(10),
      openingMinor: proposedMinor !== null ? proposedMinor.toString(10) : null,
    },
    changed,
    requiresAcceptance: changed,
  };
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

export function getTodayInTimeZone(timeZone: string, now = new Date()): Day {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);

  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  const day = parts.find((p) => p.type === "day")?.value;
  if (!year || !month || !day) {
    throw new Error(`Unable to format date in timezone: ${timeZone}`);
  }
  return assertIsoDay(`${year}-${month}-${day}`);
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
    throw new NotFoundError("Workspace not found in active scope");
  }
  return {
    kind: row.kind,
    timezone: row.timezone,
  };
}

function mapAccountDto(
  row: AccountDbRow,
  balanceMinor: bigint | null,
  balanceAsOf: Day,
): AccountDto {
  const isUnknown = row.opening_state === "unknown";
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    name: row.name,
    kind: row.kind,
    currency: normalizeCurrency(row.currency),
    parentAccountId: row.parent_account_id,
    openingState: row.opening_state,
    openingBalanceMinor: isUnknown
      ? null
      : assertPgBigInt(
          BigInt(row.opening_balance_minor),
          "opening_balance_minor",
        ).toString(),
    openingBalanceOn: assertIsoDay(String(row.opening_balance_on).slice(0, 10)),
    balanceMinor:
      isUnknown || balanceMinor === null
        ? null
        : assertPgBigInt(balanceMinor, "balance_minor").toString(),
    balanceAsOf,
    archivedAt: row.archived_at ? toIsoInstant(row.archived_at) : null,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(),
  };
}

export async function resolveTargetScope(
  tx: Tx,
  ctx: Ctx,
  visibility: Visibility,
): Promise<Scope> {
  const load = async (): Promise<Scope | null> => {
    const res =
      visibility === "shared"
        ? await tx.client.query<{
            workspace_id: string;
            id: string;
            owner_user_id: string;
            visibility: Visibility;
          }>(
            `SELECT workspace_id, id, owner_user_id, visibility
             FROM public.scopes
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND visibility = 'shared'
             LIMIT 1`,
          )
        : await tx.client.query<{
            workspace_id: string;
            id: string;
            owner_user_id: string;
            visibility: Visibility;
          }>(
            `SELECT workspace_id, id, owner_user_id, visibility
             FROM public.scopes
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND visibility = 'private'
               AND owner_user_id = app_rls.ctx_user_id()
             LIMIT 1`,
          );

    const row = res.rows[0];
    if (!row) return null;
    return {
      workspace_id: row.workspace_id,
      scope_id: row.id,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
    };
  };

  let scope = await load();
  if (!scope && visibility === "private") {
    await tx.client.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'private')
       ON CONFLICT (workspace_id, owner_user_id) WHERE visibility = 'private' DO NOTHING`,
      [ctx.workspace_id, ctx.user_id],
    );
    scope = await load();
  }

  if (!scope) {
    throw new NotFoundError("Target workspace scope not found", {
      code: "SCOPE_NOT_FOUND",
    });
  }

  await assertScope(tx, scope);
  return scope;
}

/**
 * Acquires the workspace-scoped account hierarchy advisory lock.
 * MUST ALWAYS be called BEFORE acquiring row locks (`FOR UPDATE` / `FOR SHARE`)
 * on `public.accounts` to guarantee deadlock-free tree serialization across
 * concurrent create, reparent, and archive transactions.
 */
async function acquireAccountTreeLock(tx: Tx): Promise<void> {
  await tx.client.query(
    "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('tresorium:acct-tree:' || app_rls.ctx_workspace_id()::text, 0))",
  );
}

async function validateParentAccount(
  tx: Tx,
  params: {
    readonly parentAccountId: Id;
    readonly scopeId: Id;
    readonly visibility: Visibility;
    readonly selfAccountId?: Id;
  },
): Promise<void> {
  if (
    params.selfAccountId !== undefined &&
    params.parentAccountId === params.selfAccountId
  ) {
    throw new ValidationError("An account cannot be its own parent", {
      code: "INVALID_PARENT_ACCOUNT",
    });
  }

  const parentRes = await tx.client.query<{
    id: string;
    scope_id: string;
    visibility: Visibility;
    archived_at: Date | string | null;
  }>(
    `SELECT id, scope_id, visibility, archived_at
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1
     FOR SHARE`,
    [params.parentAccountId],
  );

  const parent = parentRes.rows[0];
  if (!parent) {
    throw new NotFoundError("Parent account not found in active scope", {
      code: "PARENT_ACCOUNT_NOT_FOUND",
    });
  }

  if (
    parent.scope_id !== params.scopeId ||
    parent.visibility !== params.visibility
  ) {
    throw new ValidationError(
      "Parent account must belong to the exact same workspace scope",
      {
        code: "CROSS_SCOPE_PARENT_ACCOUNT",
      },
    );
  }

  if (parent.archived_at !== null) {
    throw new ValidationError("Cannot link to an archived parent account", {
      code: "PARENT_ACCOUNT_ARCHIVED",
    });
  }

  if (params.selfAccountId !== undefined) {
    const cycleRes = await tx.client.query<{ hit: number; max_depth: number }>(
      `WITH RECURSIVE ancestors AS (
         SELECT id, parent_account_id, 1 AS depth
         FROM public.accounts
         WHERE id = $1::uuid
         UNION ALL
         SELECT a.id, a.parent_account_id, anc.depth + 1
         FROM public.accounts AS a
         JOIN ancestors AS anc ON a.id = anc.parent_account_id
         WHERE anc.depth < 64
       )
       SELECT
         COALESCE(MAX(CASE WHEN id = $2::uuid THEN 1 ELSE 0 END), 0) AS hit,
         COALESCE(MAX(depth), 0) AS max_depth
       FROM ancestors`,
      [params.parentAccountId, params.selfAccountId],
    );
    const hit = Number(cycleRes.rows[0]?.hit ?? 0);
    const maxDepth = Number(cycleRes.rows[0]?.max_depth ?? 0);
    if (hit > 0) {
      throw new ValidationError(
        "Account hierarchy cycle detected: parent cannot be a descendant",
        {
          code: "ACCOUNT_PARENT_CYCLE",
        },
      );
    }
    if (maxDepth >= 64) {
      throw new ValidationError("Account hierarchy exceeds maximum depth", {
        code: "ACCOUNT_HIERARCHY_TOO_DEEP",
      });
    }
  }
}

export async function listAccounts(
  tx: Tx,
  options: {
    readonly includeArchived?: boolean;
    readonly day?: Day;
    readonly view?: View;
  } = {},
): Promise<ListAccountsResponseDto> {
  const meta = await getWorkspaceMeta(tx);
  const asOfDay = options.day
    ? assertIsoDay(options.day)
    : getTodayInTimeZone(meta.timezone);
  const includeArchived = options.includeArchived ?? false;
  const view = parseViewParam(options.view, "all");
  const scopeIds = await visibleScopes(tx, view);

  const res = await tx.client.query<AccountWithBalanceRow>(
    `SELECT
       a.id,
       a.workspace_id,
       a.scope_id,
       a.owner_user_id,
       a.visibility,
       a.name,
       a.kind,
       a.currency,
       a.parent_account_id,
       a.opening_state,
       a.opening_balance_minor::text AS opening_balance_minor,
       a.opening_balance_on::text AS opening_balance_on,
       a.archived_at,
       a.created_at,
       a.revision::text AS revision,
       CASE
         WHEN a.opening_state = 'unknown' THEN NULL
         WHEN $1::date < a.opening_balance_on THEN '0'
         ELSE (
           a.opening_balance_minor::numeric + COALESCE((
             SELECT SUM(t.amount_minor)
             FROM public.transactions AS t
             WHERE t.workspace_id = a.workspace_id
               AND t.scope_id = a.scope_id
               AND t.account_id = a.id
               AND t.status = 'posted'
               AND t.booked_on >= a.opening_balance_on
               AND t.booked_on <= $1::date
           ), 0)
         )::text
       END AS balance_minor
     FROM public.accounts AS a
     WHERE a.scope_id = ANY($3::uuid[])
       AND ($2::boolean OR a.archived_at IS NULL)
     ORDER BY a.created_at ASC, a.id ASC`,
    [asOfDay, includeArchived, scopeIds],
  );

  return {
    workspaceKind: meta.kind,
    day: asOfDay,
    accounts: res.rows.map((row) =>
      mapAccountDto(
        row,
        row.opening_state === "unknown" || row.balance_minor === null
          ? null
          : assertPgBigInt(BigInt(row.balance_minor), "balance"),
        asOfDay,
      ),
    ),
  };
}

export async function createAccount(
  tx: Tx,
  ctx: Ctx,
  input: CreateAccountBodyDto,
): Promise<AccountDto> {
  const meta = await getWorkspaceMeta(tx);
  const visibility: Visibility = input.visibility ?? "shared";
  const scope = await resolveTargetScope(tx, ctx, visibility);
  const currency = normalizeCurrency(input.currency);
  const openingState: OpeningState = input.openingState ?? "known";
  const openingBalanceMinor =
    openingState === "unknown"
      ? 0n
      : assertPgBigInt(
          BigInt(input.openingBalanceMinor ?? "0"),
          "openingBalanceMinor",
        );
  const openingBalanceOn = assertIsoDay(input.openingBalanceOn);
  const parentAccountId = input.parentAccountId ?? null;

  if (parentAccountId !== null) {
    await acquireAccountTreeLock(tx);
    await validateParentAccount(tx, {
      parentAccountId,
      scopeId: scope.scope_id,
      visibility: scope.visibility,
    });
  }

  const inserted = await tx.client.query<AccountDbRow>(
    `INSERT INTO public.accounts (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       kind,
       currency,
       parent_account_id,
       opening_state,
       opening_balance_minor,
       opening_balance_on
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::text,
       $6::text,
       $7::text,
       $8::uuid,
       $9::text,
       $10::bigint,
       $11::date
     )
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       kind,
       currency,
       parent_account_id,
       opening_state,
       opening_balance_minor::text AS opening_balance_minor,
       opening_balance_on::text AS opening_balance_on,
       archived_at,
       created_at,
       revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      input.name,
      input.kind,
      currency,
      parentAccountId,
      openingState,
      openingBalanceMinor.toString(),
      openingBalanceOn,
    ],
  );

  const row = inserted.rows[0]!;
  const today = getTodayInTimeZone(meta.timezone);
  if (row.opening_state === "unknown") {
    return mapAccountDto(row, null, today);
  }
  const computed = await balance(tx, row.id, today);
  return mapAccountDto(row, computed.minor, today);
}

export async function previewAccountOpening(
  tx: Tx,
  accountId: Id,
  anchorInput: OpeningAnchorInputDto,
): Promise<ImportOpeningPreviewDto> {
  const res = await tx.client.query<AccountDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       kind,
       currency,
       parent_account_id,
       opening_state,
       opening_balance_minor::text AS opening_balance_minor,
       opening_balance_on::text AS opening_balance_on,
       archived_at,
       created_at,
       revision::text AS revision
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1`,
    [accountId],
  );
  const account = res.rows[0];
  if (!account) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const posted = await loadPostedAccountMovements(tx, {
    workspaceId: account.workspace_id,
    scopeId: account.scope_id,
    accountId: account.id,
  });
  const anchor = parseOpeningAnchorInput(anchorInput);
  return computeOpeningPreview({
    account: {
      currency: account.currency,
      openingState: account.opening_state,
      openingBalanceMinor: assertPgBigInt(
        BigInt(account.opening_balance_minor),
        "opening_balance_minor",
      ),
      openingBalanceOn: assertIsoDay(
        String(account.opening_balance_on).slice(0, 10),
      ),
      revision: account.revision,
    },
    existingPosted: posted,
    newImportMovements: [],
    anchor,
  });
}

export async function updateAccount(
  tx: Tx,
  accountId: Id,
  input: UpdateAccountBodyDto,
): Promise<AccountDto> {
  const meta = await getWorkspaceMeta(tx);

  // Strict global lock hierarchy: acct-tree -> reconcile:<accountId> -> accounts FOR UPDATE
  if (input.parentAccountId !== undefined && input.parentAccountId !== null) {
    await acquireAccountTreeLock(tx);
  }

  const modifiesOpening =
    input.openingAnchor !== undefined ||
    input.openingState !== undefined ||
    input.openingBalanceMinor !== undefined ||
    input.openingBalanceOn !== undefined;

  if (modifiesOpening) {
    await tx.client.query(
      `SELECT pg_catalog.pg_advisory_xact_lock(
         pg_catalog.hashtextextended('tresorium:reconcile:' || $1::text, 0)
       )`,
      [accountId.toLowerCase()],
    );
  }

  const currentRes = await tx.client.query<AccountDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       kind,
       currency,
       parent_account_id,
       opening_state,
       opening_balance_minor::text AS opening_balance_minor,
       opening_balance_on::text AS opening_balance_on,
       archived_at,
       created_at,
       revision::text AS revision
     FROM public.accounts
     WHERE id = $1::uuid
     FOR UPDATE`,
    [accountId],
  );

  const current = currentRes.rows[0];
  if (!current) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (BigInt(current.revision) !== BigInt(input.revision)) {
    throw new ConflictError("Account was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.revision,
        currentRevision: current.revision,
      },
    });
  }

  const nextCurrency =
    input.currency !== undefined
      ? normalizeCurrency(input.currency)
      : normalizeCurrency(current.currency);

  if (nextCurrency !== normalizeCurrency(current.currency)) {
    const historyCheck = await tx.client.query<{ exists: number }>(
      `SELECT 1 AS exists
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND account_id = $3::uuid
       LIMIT 1`,
      [current.workspace_id, current.scope_id, accountId],
    );
    if (historyCheck.rows.length > 0) {
      throw new ConflictError(
        "Cannot change currency of an account that has transaction history",
        {
          code: "ACCOUNT_CURRENCY_IMMUTABLE",
        },
      );
    }
  }

  const nextParentAccountId =
    input.parentAccountId !== undefined
      ? input.parentAccountId
      : current.parent_account_id;

  if (
    input.parentAccountId !== undefined &&
    input.parentAccountId !== null &&
    input.parentAccountId !== current.parent_account_id
  ) {
    await validateParentAccount(tx, {
      parentAccountId: input.parentAccountId,
      scopeId: current.scope_id,
      visibility: current.visibility,
      selfAccountId: current.id,
    });
  }

  const nextName = input.name ?? current.name;
  const nextKind = input.kind ?? current.kind;
  const currentOpeningOn = assertIsoDay(
    String(current.opening_balance_on).slice(0, 10),
  );

  let nextOpeningState: OpeningState = current.opening_state;
  let nextOpeningBalanceMinor = assertPgBigInt(
    BigInt(current.opening_balance_minor),
    "openingBalanceMinor",
  );
  let nextOpeningBalanceOn: Day = currentOpeningOn;
  let earliestPostedForRecalc: Day | null = null;

  if (input.openingAnchor !== undefined) {
    const posted = await loadPostedAccountMovements(tx, {
      workspaceId: current.workspace_id,
      scopeId: current.scope_id,
      accountId: current.id,
    });
    const anchor = parseOpeningAnchorInput(input.openingAnchor);
    let earliestPosted: Day | null = null;
    for (const m of posted) {
      if (earliestPosted === null || m.day < earliestPosted) {
        earliestPosted = m.day;
      }
    }
    earliestPostedForRecalc = earliestPosted;
    const first: Day =
      earliestPosted ??
      (anchor.kind === "unknown" ? currentOpeningOn : anchor.day);
    const derived = deriveOpening(anchor, first, posted);
    nextOpeningState = anchor.kind === "unknown" ? "unknown" : "known";
    nextOpeningBalanceOn = derived.on;
    nextOpeningBalanceMinor = derived.minor === null ? 0n : derived.minor;
  } else if (modifiesOpening) {
    nextOpeningState = input.openingState ?? current.opening_state;
    if (nextOpeningState === "unknown") {
      if (
        input.openingBalanceMinor !== undefined &&
        input.openingBalanceMinor !== null &&
        BigInt(input.openingBalanceMinor) !== 0n
      ) {
        throw new ValidationError(
          "Cannot set a non-zero openingBalanceMinor while openingState is 'unknown'; pass openingState: 'known' or use openingAnchor",
          { code: "OPENING_STATE_CONFLICT" },
        );
      }
      nextOpeningBalanceMinor = 0n;
    } else {
      if (
        current.opening_state === "unknown" &&
        (input.openingBalanceMinor === undefined ||
          input.openingBalanceMinor === null)
      ) {
        throw new ValidationError(
          "Transitioning opening state from 'unknown' to 'known' requires openingBalanceMinor",
          { code: "OPENING_BALANCE_REQUIRED" },
        );
      }
      if (input.openingBalanceMinor === null) {
        throw new ValidationError(
          "Known opening state requires a numeric openingBalanceMinor",
          { code: "OPENING_BALANCE_REQUIRED" },
        );
      }
      nextOpeningBalanceMinor =
        input.openingBalanceMinor !== undefined
          ? assertPgBigInt(
              BigInt(input.openingBalanceMinor),
              "openingBalanceMinor",
            )
          : assertPgBigInt(
              BigInt(current.opening_balance_minor),
              "openingBalanceMinor",
            );
    }

    nextOpeningBalanceOn =
      input.openingBalanceOn !== undefined
        ? assertIsoDay(input.openingBalanceOn)
        : currentOpeningOn;

    if (input.openingBalanceOn !== undefined) {
      const earliestRes = await tx.client.query<{ earliest: string | null }>(
        `SELECT MIN(booked_on)::text AS earliest
         FROM public.transactions
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND account_id = $3::uuid
           AND status = 'posted'
           AND voided_at IS NULL`,
        [current.workspace_id, current.scope_id, current.id],
      );
      const earliestRaw = earliestRes.rows[0]?.earliest ?? null;
      if (earliestRaw !== null) {
        const earliestPosted = assertIsoDay(String(earliestRaw).slice(0, 10));
        earliestPostedForRecalc = earliestPosted;
        if (nextOpeningBalanceOn > earliestPosted) {
          throw new ValidationError(
            `openingBalanceOn (${nextOpeningBalanceOn}) cannot be after the earliest posted transaction (${earliestPosted})`,
            {
              code: "OPENING_DATE_AFTER_FIRST_TX",
              details: {
                openingBalanceOn: nextOpeningBalanceOn,
                earliestPostedDay: earliestPosted,
              },
            },
          );
        }
      }
    }
  }

  const updatedRes = await tx.client.query<AccountDbRow>(
    `UPDATE public.accounts
     SET name = $2::text,
         kind = $3::text,
         currency = $4::text,
         parent_account_id = $5::uuid,
         opening_state = $6::text,
         opening_balance_minor = $7::bigint,
         opening_balance_on = $8::date,
         revision = revision + 1
     WHERE id = $1::uuid
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       kind,
       currency,
       parent_account_id,
       opening_state,
       opening_balance_minor::text AS opening_balance_minor,
       opening_balance_on::text AS opening_balance_on,
       archived_at,
       created_at,
       revision::text AS revision`,
    [
      accountId,
      nextName,
      nextKind,
      nextCurrency,
      nextParentAccountId,
      nextOpeningState,
      nextOpeningBalanceMinor.toString(),
      nextOpeningBalanceOn,
    ],
  );

  const row = updatedRes.rows[0]!;

  const openingChanged =
    nextOpeningState !== current.opening_state ||
    nextOpeningBalanceOn !== currentOpeningOn ||
    nextOpeningBalanceMinor !== BigInt(current.opening_balance_minor);
  const currencyChanged = nextCurrency !== current.currency;

  if (openingChanged || currencyChanged) {
    if (earliestPostedForRecalc === null && openingChanged) {
      const earliestRes = await tx.client.query<{ earliest: string | null }>(
        `SELECT MIN(booked_on)::text AS earliest
         FROM public.transactions
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND account_id = $3::uuid
           AND status = 'posted'
           AND voided_at IS NULL`,
        [current.workspace_id, current.scope_id, current.id],
      );
      const earliestRaw = earliestRes.rows[0]?.earliest ?? null;
      if (earliestRaw !== null) {
        earliestPostedForRecalc = assertIsoDay(String(earliestRaw).slice(0, 10));
      }
    }
    let dirtyDay: Day =
      currentOpeningOn <= nextOpeningBalanceOn
        ? currentOpeningOn
        : nextOpeningBalanceOn;
    if (
      earliestPostedForRecalc !== null &&
      earliestPostedForRecalc < dirtyDay
    ) {
      dirtyDay = earliestPostedForRecalc;
    }
    const callerCtx = await resolveCallerCtxFromTx(tx);
    if (callerCtx) {
      const accountScope: Scope = {
        workspace_id: row.workspace_id,
        scope_id: row.scope_id,
        owner_user_id: row.owner_user_id,
        visibility: row.visibility,
      };
      await recalculateScopeWealthFromDay(tx, callerCtx, accountScope, dirtyDay);
    }
  }

  const today = getTodayInTimeZone(meta.timezone);
  if (row.opening_state === "unknown") {
    return mapAccountDto(row, null, today);
  }
  try {
    const computed = await balance(tx, row.id, today);
    return mapAccountDto(row, computed.minor, today);
  } catch (err) {
    if (err instanceof MoneyOverflowError) {
      throw new ValidationError(err.message, {
        code: "MONEY_OVERFLOW",
        cause: err,
      });
    }
    throw err;
  }
}

export async function setAccountArchived(
  tx: Tx,
  accountId: Id,
  archived: boolean,
): Promise<AccountDto> {
  const meta = await getWorkspaceMeta(tx);

  // Serialize archival with concurrent create/reparent operations targeting this account as parent
  if (archived) {
    await acquireAccountTreeLock(tx);
  }

  const currentRes = await tx.client.query<AccountDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       kind,
       currency,
       parent_account_id,
       opening_state,
       opening_balance_minor::text AS opening_balance_minor,
       opening_balance_on::text AS opening_balance_on,
       archived_at,
       created_at,
       revision::text AS revision
     FROM public.accounts
     WHERE id = $1::uuid
     FOR UPDATE`,
    [accountId],
  );

  const current = currentRes.rows[0];
  if (!current) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  let row: AccountDbRow = current;
  if (archived && current.archived_at === null) {
    const upd = await tx.client.query<AccountDbRow>(
      `UPDATE public.accounts
       SET archived_at = now(),
           revision = revision + 1
       WHERE id = $1::uuid
       RETURNING
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         name,
         kind,
         currency,
         parent_account_id,
         opening_state,
         opening_balance_minor::text AS opening_balance_minor,
         opening_balance_on::text AS opening_balance_on,
         archived_at,
         created_at,
         revision::text AS revision`,
      [accountId],
    );
    row = upd.rows[0]!;
  } else if (!archived && current.archived_at !== null) {
    const upd = await tx.client.query<AccountDbRow>(
      `UPDATE public.accounts
       SET archived_at = NULL,
           revision = revision + 1
       WHERE id = $1::uuid
       RETURNING
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         name,
         kind,
         currency,
         parent_account_id,
         opening_state,
         opening_balance_minor::text AS opening_balance_minor,
         opening_balance_on::text AS opening_balance_on,
         archived_at,
         created_at,
         revision::text AS revision`,
      [accountId],
    );
    row = upd.rows[0]!;
  }

  const today = getTodayInTimeZone(meta.timezone);
  if (row.opening_state === "unknown") {
    return mapAccountDto(row, null, today);
  }
  const computed = await balance(tx, row.id, today);
  return mapAccountDto(row, computed.minor, today);
}

export async function loadAccountDtoById(
  tx: Tx,
  accountId: Id,
  asOfDay?: Day,
): Promise<AccountDto> {
  const meta = await getWorkspaceMeta(tx);
  const targetDay = asOfDay ? assertIsoDay(asOfDay) : getTodayInTimeZone(meta.timezone);
  const res = await tx.client.query<AccountDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       kind,
       currency,
       parent_account_id,
       opening_state,
       opening_balance_minor::text AS opening_balance_minor,
       opening_balance_on::text AS opening_balance_on,
       archived_at,
       created_at,
       revision::text AS revision
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1`,
    [accountId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (row.opening_state === "unknown") {
    return mapAccountDto(row, null, targetDay);
  }
  const computed = await balance(tx, row.id, targetDay);
  return mapAccountDto(row, computed.minor, targetDay);
}

export function registerAccountRoutes(app: FastifyInstance): void {
  registerV1Route(app, {
    method: "GET",
    path: "/accounts",
    scope: "read:accounts",
    summary: "List visible workspace accounts with balances as of a given day",
    tags: ["ledger", "accounts"],
    querySchema: ListAccountsQuerySchema,
    responseSchema: ListAccountsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const result = await runScoped((tx) =>
        listAccounts(tx, {
          includeArchived: query.includeArchived === "true",
          day: query.day,
          ...(query.view !== undefined ? { view: query.view } : {}),
        }),
      );
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/accounts",
    scope: "write:accounts",
    summary: "Create a ledger account with opening balance and scope",
    tags: ["ledger", "accounts"],
    bodySchema: CreateAccountBodySchema,
    responseSchema: AccountResponseSchema,
    handler: async ({ ctx, body, tx }) => {
      const account = await createAccount(tx!, ctx, body);
      return {
        statusCode: 201,
        body: { account },
      };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/accounts/:id",
    scope: "write:accounts",
    summary: "Update ledger account metadata or opening balance with optimistic locking",
    tags: ["ledger", "accounts"],
    paramsSchema: AccountIdParamsSchema,
    bodySchema: UpdateAccountBodySchema,
    responseSchema: AccountResponseSchema,
    handler: async ({ params, body, tx }) => {
      const account = await updateAccount(tx!, params.id, body);
      return {
        statusCode: 200,
        body: { account },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/accounts/:id/archive",
    scope: "write:accounts",
    summary: "Archive an account while preserving full ledger history",
    tags: ["ledger", "accounts"],
    paramsSchema: AccountIdParamsSchema,
    responseSchema: AccountResponseSchema,
    handler: async ({ params, tx }) => {
      const account = await setAccountArchived(tx!, params.id, true);
      return {
        statusCode: 200,
        body: { account },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/accounts/:id/unarchive",
    scope: "write:accounts",
    summary: "Restore a previously archived ledger account",
    tags: ["ledger", "accounts"],
    paramsSchema: AccountIdParamsSchema,
    responseSchema: AccountResponseSchema,
    handler: async ({ params, tx }) => {
      const account = await setAccountArchived(tx!, params.id, false);
      return {
        statusCode: 200,
        body: { account },
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/accounts/:id/balance",
    scope: "read:accounts",
    summary: "Compute exact account balance as of a calendar day",
    tags: ["ledger", "accounts"],
    paramsSchema: AccountIdParamsSchema,
    querySchema: AccountBalanceQuerySchema,
    responseSchema: AccountBalanceResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const res = await runScoped(async (tx) => {
        const meta = await getWorkspaceMeta(tx);
        const day = query.day
          ? assertIsoDay(query.day)
          : getTodayInTimeZone(meta.timezone);
        const accRes = await tx.client.query<{
          currency: string;
          opening_state: OpeningState;
        }>(
          `SELECT currency, opening_state
           FROM public.accounts
           WHERE id = $1::uuid
           LIMIT 1`,
          [params.id],
        );
        const accRow = accRes.rows[0];
        if (!accRow) {
          throw new NotFoundError("Account not found in active scope", {
            code: "NOT_FOUND",
          });
        }
        if (accRow.opening_state === "unknown") {
          return {
            accountId: params.id,
            day,
            minor: null,
            currency: normalizeCurrency(accRow.currency),
            openingState: "unknown" as const,
          };
        }
        const computed = await balance(tx, params.id, day);
        return {
          accountId: params.id,
          day,
          minor: computed.minor.toString(),
          currency: computed.currency,
        };
      });
      return {
        statusCode: 200,
        body: res,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/accounts/:id/opening-preview",
    scope: "read:accounts",
    idempotent: false,
    summary:
      "Preview opening balance derivation equation for one of the four opening anchor paths without modifying the account",
    tags: ["ledger", "accounts"],
    paramsSchema: AccountIdParamsSchema,
    bodySchema: AccountOpeningPreviewBodySchema,
    responseSchema: AccountOpeningPreviewResponseSchema,
    handler: async ({ params, body, withScope: runScoped }) => {
      const opening = await runScoped((tx) =>
        previewAccountOpening(tx, params.id, body.anchor),
      );
      return {
        statusCode: 200,
        body: { opening },
      };
    },
  });
}
