import { existsSync, readFileSync } from "node:fs";
import {
  type Ctx,
  type Currency,
  ForbiddenError,
  type Id,
  isRole,
  isUuid,
} from "@tresorium/core";
import pg from "pg";

const { Pool } = pg;

export interface BootstrapClient {
  query: pg.PoolClient["query"];
  release(err?: Error | boolean): void;
}

export interface BootstrapPoolLike {
  connect(): Promise<BootstrapClient>;
}

export type BootstrapDb = pg.Pool | BootstrapPoolLike;

export interface ProvisionOptions {
  readonly db?: BootstrapDb;
  readonly baseCurrency?: Currency;
  readonly timezone?: string;
  readonly country?: string;
}

interface ResolvedBootstrapConfig {
  readonly key: string;
  readonly config: pg.PoolConfig;
}

let defaultBootstrapPool: { key: string; pool: pg.Pool } | null = null;

function readSecretFile(
  filePath: string | undefined,
  envName: string,
): string | undefined {
  if (filePath === undefined) return undefined;
  const trimmedPath = filePath.trim();
  if (!trimmedPath) {
    throw new Error(`${envName} is set but empty`);
  }
  if (!existsSync(trimmedPath)) {
    throw new Error(`${envName} points to a missing file: ${trimmedPath}`);
  }
  const value = readFileSync(trimmedPath, "utf8").trim();
  if (value.length === 0) {
    throw new Error(
      `${envName} points to an empty secret file: ${trimmedPath}`,
    );
  }
  return value;
}

function resolveBootstrapPoolConfig(
  connectionString?: string,
): ResolvedBootstrapConfig {
  if (connectionString !== undefined) {
    const trimmed = connectionString.trim();
    if (!trimmed) {
      throw new Error("Bootstrap connectionString is empty");
    }
    return {
      key: `url:${trimmed}`,
      config: {
        connectionString: trimmed,
        max: 5,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_bootstrap",
      },
    };
  }

  const bootstrapUrl =
    process.env.BOOTSTRAP_DATABASE_URL?.trim() ||
    readSecretFile(
      process.env.BOOTSTRAP_DATABASE_URL_FILE,
      "BOOTSTRAP_DATABASE_URL_FILE",
    );
  if (bootstrapUrl) {
    return {
      key: `url:${bootstrapUrl}`,
      config: {
        connectionString: bootstrapUrl,
        max: 5,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_bootstrap",
      },
    };
  }

  const databaseUrl =
    process.env.DATABASE_URL?.trim() ||
    readSecretFile(process.env.DATABASE_URL_FILE, "DATABASE_URL_FILE");
  if (databaseUrl) {
    return {
      key: `url:${databaseUrl}`,
      config: {
        connectionString: databaseUrl,
        max: 5,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_bootstrap",
      },
    };
  }

  const passwordFromFile =
    process.env.POSTGRES_PASSWORD_FILE !== undefined
      ? readSecretFile(
          process.env.POSTGRES_PASSWORD_FILE,
          "POSTGRES_PASSWORD_FILE",
        )
      : readSecretFile(process.env.PGPASSWORD_FILE, "PGPASSWORD_FILE");

  const host = process.env.PGHOST?.trim();
  if (host) {
    const port = Number.parseInt(process.env.PGPORT ?? "5432", 10);
    const resolvedPort = Number.isFinite(port) ? port : 5432;
    const user = process.env.PGUSER?.trim() || "tresorium";
    const database = process.env.PGDATABASE?.trim() || "tresorium";
    const password = process.env.PGPASSWORD?.trim() || passwordFromFile;

    return {
      key: `pg:${user}@${host}:${resolvedPort}/${database}`,
      config: {
        host,
        port: resolvedPort,
        user,
        database,
        password,
        max: 5,
        connectionTimeoutMillis: 5000,
        application_name: "tresorium_bootstrap",
      },
    };
  }

  throw new Error(
    "Database configuration missing for bootstrap: set BOOTSTRAP_DATABASE_URL, DATABASE_URL, or PGHOST",
  );
}

export function createBootstrapPool(connectionString?: string): pg.Pool {
  const { config } = resolveBootstrapPoolConfig(connectionString);
  const pool = new Pool(config);
  pool.on("error", () => {
    // Prevent unhandled 'error' event on idle pooled clients from crashing the process
  });
  return pool;
}

async function getDefaultBootstrapPool(): Promise<pg.Pool> {
  const { key, config } = resolveBootstrapPoolConfig();
  if (defaultBootstrapPool && defaultBootstrapPool.key === key) {
    return defaultBootstrapPool.pool;
  }

  if (defaultBootstrapPool) {
    const previous = defaultBootstrapPool.pool;
    defaultBootstrapPool = null;
    await previous.end().catch(() => undefined);
  }

  const pool = new Pool(config);
  pool.on("error", () => {
    // Prevent unhandled 'error' event on idle pooled clients from crashing the process
  });
  defaultBootstrapPool = { key, pool };
  return pool;
}

export async function closeBootstrapPool(): Promise<void> {
  if (!defaultBootstrapPool) return;
  const { pool } = defaultBootstrapPool;
  defaultBootstrapPool = null;
  await pool.end();
}

export async function withBootstrapTx<T>(
  db: BootstrapDb | undefined,
  fn: (client: BootstrapClient) => Promise<T>,
): Promise<T> {
  const pool = db ?? (await getDefaultBootstrapPool());
  const client = await pool.connect();
  let destroyClient = false;
  try {
    await client.query("BEGIN");
    // Always drop privileges to the narrow non-owner, NOBYPASSRLS bootstrap role
    await client.query("SET LOCAL ROLE tresorium_bootstrap");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Destroy the connection instead of returning a broken/aborted transaction to the pool
      destroyClient = true;
    }
    throw err;
  } finally {
    client.release(destroyClient);
  }
}

interface ResolveMembershipRow {
  workspace_id: string;
  user_id: string;
  role: string;
  epoch: string;
}

export interface ResolvedMembership {
  readonly ctx: Ctx;
  readonly epoch: bigint;
}

export async function resolveMembershipWithEpochOnClient(
  client: BootstrapClient,
  userId: Id,
  workspaceId: Id,
): Promise<ResolvedMembership> {
  if (!isUuid(userId) || !isUuid(workspaceId)) {
    throw new ForbiddenError("Access denied to workspace");
  }

  const result = await client.query<ResolveMembershipRow>(
    "SELECT workspace_id, user_id, role, epoch::text AS epoch FROM app_bootstrap.resolve_membership($1::uuid, $2::uuid)",
    [userId, workspaceId],
  );

  const row = result.rows[0];
  if (!row || result.rows.length !== 1) {
    throw new ForbiddenError(
      "User does not have an active membership in this workspace",
    );
  }

  if (!isRole(row.role)) {
    throw new Error(`Unexpected membership role returned: ${row.role}`);
  }

  return {
    ctx: {
      workspace_id: row.workspace_id,
      user_id: row.user_id,
      role: row.role,
    },
    epoch: BigInt(row.epoch),
  };
}

export async function resolveMembershipWithEpoch(
  userId: Id,
  workspaceId: Id,
  db?: BootstrapDb,
): Promise<ResolvedMembership> {
  if (!isUuid(userId) || !isUuid(workspaceId)) {
    throw new ForbiddenError("Access denied to workspace");
  }

  return await withBootstrapTx(db, (client) =>
    resolveMembershipWithEpochOnClient(client, userId, workspaceId),
  );
}

export async function resolveLiveAllowanceGuardianFingerprintViaBootstrap(
  userId: Id,
  workspaceId: Id,
  db?: BootstrapDb,
): Promise<string | null> {
  if (!isUuid(userId) || !isUuid(workspaceId)) {
    return null;
  }

  return await withBootstrapTx(db, async (client) => {
    const res = await client.query<{ fp: string | null }>(
      `SELECT CASE
         WHEN pg_catalog.to_regprocedure('app_bootstrap.live_allowance_guardian_fingerprint(uuid, uuid)') IS NOT NULL
         THEN app_bootstrap.live_allowance_guardian_fingerprint($1::uuid, $2::uuid)
         ELSE ''
       END AS fp`,
      [workspaceId, userId],
    );
    return res.rows[0]?.fp ?? null;
  });
}

export async function resolveContext(
  userId: Id,
  workspaceId: Id,
  db?: BootstrapDb,
): Promise<Ctx> {
  const resolved = await resolveMembershipWithEpoch(userId, workspaceId, db);
  return resolved.ctx;
}

export async function resolveDefaultMembershipWithEpoch(
  userId: Id,
  db?: BootstrapDb,
): Promise<ResolvedMembership> {
  if (!isUuid(userId)) {
    throw new ForbiddenError("Access denied to workspace");
  }

  return await withBootstrapTx(db, async (client) => {
    let result = await client.query<ResolveMembershipRow>(
      "SELECT workspace_id, user_id, role, epoch::text AS epoch FROM app_bootstrap.resolve_default_workspace($1::uuid)",
      [userId],
    );

    let row = result.rows[0];
    if (!row || result.rows.length !== 1) {
      // C3 durable partial-commit recovery: if a verified owner crashed between
      // emailVerified=true and afterEmailVerification, provision their personal
      // workspace idempotently right here and re-resolve.
      const provRes = await client.query<{ provisioned: boolean }>(
        "SELECT app_bootstrap.provision_owner_workspace_if_entitled($1::uuid) AS provisioned",
        [userId],
      );
      if (provRes.rows[0]?.provisioned === true) {
        result = await client.query<ResolveMembershipRow>(
          "SELECT workspace_id, user_id, role, epoch::text AS epoch FROM app_bootstrap.resolve_default_workspace($1::uuid)",
          [userId],
        );
        row = result.rows[0];
      }
    }

    if (!row || result.rows.length !== 1) {
      throw new ForbiddenError(
        "User does not have an active workspace membership",
      );
    }

    if (!isRole(row.role)) {
      throw new Error(`Unexpected membership role returned: ${row.role}`);
    }

    return {
      ctx: {
        workspace_id: row.workspace_id,
        user_id: row.user_id,
        role: row.role,
      },
      epoch: BigInt(row.epoch),
    };
  });
}

export async function resolveDefaultContext(
  userId: Id,
  db?: BootstrapDb,
): Promise<Ctx> {
  const resolved = await resolveDefaultMembershipWithEpoch(userId, db);
  return resolved.ctx;
}

interface ProvisionRow {
  workspace_id: string;
  user_id: string;
  role: string;
  shared_scope_id: string;
  private_scope_id: string;
  created: boolean;
}

export async function provision(
  userId: Id,
  options: ProvisionOptions = {},
): Promise<Ctx> {
  if (!isUuid(userId)) {
    throw new RangeError("Invalid userId: expected UUID");
  }

  const baseCurrency = options.baseCurrency ?? "PLN";
  const timezone = options.timezone ?? "Europe/Warsaw";
  const country = options.country ?? "PL";

  return await withBootstrapTx(options.db, async (client) => {
    const result = await client.query<ProvisionRow>(
      "SELECT workspace_id, user_id, role, shared_scope_id, private_scope_id, created FROM app_bootstrap.provision_personal_workspace($1::uuid, $2::text, $3::text, $4::text)",
      [userId, baseCurrency, timezone, country],
    );

    const row = result.rows[0];
    if (!row) {
      throw new Error(
        "Bootstrap provisioning failed to return a workspace context",
      );
    }

    if (!isRole(row.role)) {
      throw new Error(`Unexpected provisioned role returned: ${row.role}`);
    }

    return {
      workspace_id: row.workspace_id,
      user_id: row.user_id,
      role: row.role,
    };
  });
}

export interface RegistrationStatusSnapshot {
  readonly open: boolean;
  readonly maxAccounts: number | null;
  readonly usedAccounts: number;
  readonly remainingAccounts: number | null;
}

export async function getRegistrationStatus(
  db?: BootstrapDb,
): Promise<RegistrationStatusSnapshot> {
  return await withBootstrapTx(db, async (client) => {
    const res = await client.query<{
      registration_mode: string;
      max_accounts: number | null;
      used_accounts: string;
    }>(
      `SELECT registration_mode, max_accounts, used_accounts::text AS used_accounts
       FROM app_bootstrap.get_registration_status()`,
    );
    const row = res.rows[0];
    const mode: "open" | "closed" =
      row?.registration_mode === "closed" ? "closed" : "open";
    const maxAccounts =
      row?.max_accounts !== null && row?.max_accounts !== undefined
        ? Number(row.max_accounts)
        : null;
    const usedAccounts = Number(row?.used_accounts ?? "0");
    const remainingAccounts =
      maxAccounts === null ? null : Math.max(0, maxAccounts - usedAccounts);
    const open =
      mode === "open" && (maxAccounts === null || usedAccounts < maxAccounts);
    return {
      open,
      maxAccounts,
      usedAccounts,
      remainingAccounts,
    };
  });
}

export interface SeedOperatorRuntimeSettingsInput {
  readonly maxAccounts?: number | null;
  readonly defaultTrialDays?: number | null;
  readonly defaultGraceDays?: number | null;
  readonly defaultMaxOwnedWorkspaces?: number | null;
  readonly defaultMaxMembers?: bigint | null;
  readonly defaultMaxStorageBytes?: bigint | null;
}

export async function seedOperatorRuntimeSettings(
  input: SeedOperatorRuntimeSettingsInput,
  db?: BootstrapDb,
): Promise<void> {
  if (
    input.maxAccounts === undefined &&
    input.defaultTrialDays === undefined &&
    input.defaultGraceDays === undefined &&
    input.defaultMaxOwnedWorkspaces === undefined &&
    input.defaultMaxMembers === undefined &&
    input.defaultMaxStorageBytes === undefined
  ) {
    return;
  }

  await withBootstrapTx(db, async (client) => {
    await client.query(
      `SELECT app_bootstrap.seed_operator_runtime_settings(
         $1::integer,
         $2::integer,
         $3::integer,
         $4::integer,
         $5::bigint,
         $6::bigint
       )`,
      [
        input.maxAccounts ?? null,
        input.defaultTrialDays ?? null,
        input.defaultGraceDays ?? null,
        input.defaultMaxOwnedWorkspaces ?? null,
        input.defaultMaxMembers !== undefined &&
        input.defaultMaxMembers !== null
          ? input.defaultMaxMembers.toString()
          : null,
        input.defaultMaxStorageBytes !== undefined &&
        input.defaultMaxStorageBytes !== null
          ? input.defaultMaxStorageBytes.toString()
          : null,
      ],
    );
  });
}

export interface PendingSignupMetadata {
  readonly userId: Id;
  readonly signupLocale: string | null;
  readonly termsVersion: string | null;
  readonly termsAcceptedAt: string | null;
  readonly updatesOptIn: boolean;
  readonly pendingInviteTokenHash: string | null;
}

export async function saveAccountConsent(
  input: {
    readonly userId: Id;
    readonly signupLocale?: string | null;
    readonly termsVersion?: string | null;
    readonly termsAcceptedAt?: string | null;
    readonly updatesOptIn?: boolean;
    readonly updatesOptInAt?: string | null;
  },
  db?: BootstrapDb,
): Promise<void> {
  if (!isUuid(input.userId)) {
    throw new RangeError("Invalid userId: expected UUID");
  }
  await withBootstrapTx(db, async (client) => {
    await client.query(
      `SELECT app_bootstrap.save_account_consent(
         $1::uuid,
         $2::text,
         $3::text,
         $4::timestamptz,
         $5::boolean,
         $6::timestamptz
       )`,
      [
        input.userId,
        input.signupLocale ?? null,
        input.termsVersion ?? null,
        input.termsAcceptedAt ?? null,
        input.updatesOptIn === true,
        input.updatesOptInAt ?? null,
      ],
    );
  });
}

export async function assertAuthUserExistsLockedOnClient(
  client: BootstrapClient,
  userId: Id,
): Promise<boolean> {
  if (!isUuid(userId)) {
    return false;
  }
  const res = await client.query<{ exists: boolean }>(
    "SELECT app_bootstrap.assert_auth_user_exists_locked($1::uuid) AS exists",
    [userId],
  );
  return res.rows[0]?.exists === true;
}

export async function savePendingSignupMetadata(
  input: {
    readonly userId: Id;
    readonly signupLocale?: string | null;
    readonly termsVersion?: string | null;
    readonly termsAcceptedAt?: string | null;
    readonly updatesOptIn?: boolean;
    readonly pendingInviteTokenHash?: string | null;
  },
  db?: BootstrapDb,
): Promise<void> {
  if (!isUuid(input.userId)) {
    throw new RangeError("Invalid userId: expected UUID");
  }
  await withBootstrapTx(db, async (client) => {
    await client.query(
      `SELECT app_bootstrap.save_pending_signup_metadata(
         $1::uuid,
         $2::text,
         $3::text,
         $4::timestamptz,
         $5::boolean,
         $6::text
       )`,
      [
        input.userId,
        input.signupLocale ?? null,
        input.termsVersion ?? null,
        input.termsAcceptedAt ?? null,
        input.updatesOptIn === true,
        input.pendingInviteTokenHash ?? null,
      ],
    );
  });
}

export async function getPendingSignupMetadata(
  userId: Id,
  db?: BootstrapDb,
): Promise<PendingSignupMetadata | null> {
  if (!isUuid(userId)) return null;
  return await withBootstrapTx(db, async (client) => {
    const res = await client.query<{
      user_id: string;
      signup_locale: string | null;
      terms_version: string | null;
      terms_accepted_at: Date | string | null;
      updates_opt_in: boolean;
      pending_invite_token: string | null;
    }>(
      `SELECT user_id, signup_locale, terms_version, terms_accepted_at,
              updates_opt_in, pending_invite_token
       FROM app_bootstrap.get_pending_signup_metadata($1::uuid)`,
      [userId],
    );
    const row = res.rows[0];
    if (!row) return null;
    const termsAcceptedAt =
      row.terms_accepted_at instanceof Date
        ? row.terms_accepted_at.toISOString()
        : typeof row.terms_accepted_at === "string"
          ? row.terms_accepted_at
          : null;
    return {
      userId: row.user_id,
      signupLocale: row.signup_locale,
      termsVersion: row.terms_version,
      termsAcceptedAt,
      updatesOptIn: row.updates_opt_in === true,
      pendingInviteTokenHash: row.pending_invite_token,
    };
  });
}

export async function deletePendingSignupMetadata(
  userId: Id,
  db?: BootstrapDb,
): Promise<void> {
  if (!isUuid(userId)) return;
  await withBootstrapTx(db, async (client) => {
    await client.query(
      "SELECT app_bootstrap.delete_pending_signup_metadata($1::uuid)",
      [userId],
    );
  });
}

export type SignupEligibilityOutcome =
  | "allowed"
  | "invite_allowed"
  | "registration_closed"
  | "registration_cap_reached"
  | "invalid_invite"
  | "invite_expired"
  | "invite_revoked"
  | "invite_already_used"
  | "invite_email_mismatch"
  | "target_workspace_expired"
  | "target_workspace_suspended";

export async function checkSignupEligibility(
  email: string,
  inviteTokenHash: string | null,
  db?: BootstrapDb,
): Promise<{
  readonly outcome: SignupEligibilityOutcome;
  readonly targetWorkspaceId: string | null;
}> {
  return await withBootstrapTx(db, async (client) => {
    const res = await client.query<{
      outcome: string;
      target_workspace_id: string | null;
    }>(
      `SELECT outcome, target_workspace_id::text AS target_workspace_id
       FROM app_bootstrap.check_signup_eligibility($1::text, $2::text)`,
      [email, inviteTokenHash],
    );
    const row = res.rows[0];
    return {
      outcome: (row?.outcome ?? "allowed") as SignupEligibilityOutcome,
      targetWorkspaceId: row?.target_workspace_id ?? null,
    };
  });
}

export interface ClaimRegistrationSlotFallbackDefaults {
  readonly trialDays?: number | null;
  readonly graceDays?: number | null;
  readonly maxOwnedWorkspaces?: number | null;
  readonly maxMembers?: bigint | null;
  readonly maxStorageBytes?: bigint | null;
}

export interface ClaimRegistrationSlotResult {
  readonly outcome:
    | "allowed"
    | "registration_closed"
    | "registration_cap_reached"
    | "invalid_invite"
    | "invite_expired"
    | "invite_revoked"
    | "invite_already_used"
    | "invite_email_mismatch"
    | "target_workspace_expired"
    | "target_workspace_suspended";
  readonly mode: "owner" | "invite";
  readonly inviteTokenHash: string | null;
  readonly signupLocale: string | null;
}

export async function claimRegistrationSlotOnVerification(
  userId: Id,
  userEmail: string,
  defaults: ClaimRegistrationSlotFallbackDefaults = {},
  db?: BootstrapDb,
): Promise<ClaimRegistrationSlotResult> {
  if (!isUuid(userId)) {
    throw new RangeError("Invalid userId: expected UUID");
  }
  return await withBootstrapTx(db, async (client) => {
    const res = await client.query<{
      outcome: string;
      mode: string;
      invite_token_hash: string | null;
      signup_locale: string | null;
    }>(
      `SELECT outcome, mode, invite_token_hash, signup_locale
       FROM app_bootstrap.claim_registration_slot_on_verification(
         $1::uuid,
         $2::text,
         $3::integer,
         $4::integer,
         $5::integer,
         $6::bigint,
         $7::bigint
       )`,
      [
        userId,
        userEmail,
        defaults.trialDays ?? null,
        defaults.graceDays ?? null,
        defaults.maxOwnedWorkspaces ?? null,
        defaults.maxMembers !== undefined && defaults.maxMembers !== null
          ? defaults.maxMembers.toString()
          : null,
        defaults.maxStorageBytes !== undefined &&
        defaults.maxStorageBytes !== null
          ? defaults.maxStorageBytes.toString()
          : null,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error(
        "claim_registration_slot_on_verification returned no result",
      );
    }
    return {
      outcome: row.outcome as ClaimRegistrationSlotResult["outcome"],
      mode: row.mode === "invite" ? "invite" : "owner",
      inviteTokenHash: row.invite_token_hash,
      signupLocale: row.signup_locale,
    };
  });
}

export async function acceptWorkspaceInviteByHash(
  params: {
    readonly tokenHash: string;
    readonly userId: Id;
    readonly userEmail: string;
    readonly emailVerified: boolean;
  },
  db?: BootstrapDb,
): Promise<{
  readonly outcome: string;
  readonly workspaceId: string | null;
  readonly role: string | null;
}> {
  if (!isUuid(params.userId)) {
    throw new RangeError("Invalid userId: expected UUID");
  }
  return await withBootstrapTx(db, async (client) => {
    const res = await client.query<{
      outcome: string;
      workspace_id: string | null;
      role: string | null;
    }>(
      `SELECT outcome, workspace_id::text AS workspace_id, role
       FROM app_bootstrap.accept_workspace_invite(
         $1::text,
         $2::uuid,
         $3::text,
         $4::boolean
       )`,
      [
        params.tokenHash,
        params.userId,
        params.userEmail,
        params.emailVerified,
      ],
    );
    const row = res.rows[0];
    return {
      outcome: row?.outcome ?? "invalid",
      workspaceId: row?.workspace_id ?? null,
      role: row?.role ?? null,
    };
  });
}

export interface CleanupUnverifiedUsersResult {
  readonly deletedUsers: number;
  readonly deletedPendingMetadata: number;
}

export async function cleanupExpiredUnverifiedUsers(
  options: { readonly cutoff?: Date; readonly db?: BootstrapDb } = {},
): Promise<CleanupUnverifiedUsersResult> {
  return await withBootstrapTx(options.db, async (client) => {
    const res = options.cutoff
      ? await client.query<{
          deleted_users: number;
          deleted_pending_metadata: number;
        }>(
          `SELECT deleted_users, deleted_pending_metadata
           FROM app_bootstrap.cleanup_expired_unverified_users($1::timestamptz)`,
          [options.cutoff.toISOString()],
        )
      : await client.query<{
          deleted_users: number;
          deleted_pending_metadata: number;
        }>(
          `SELECT deleted_users, deleted_pending_metadata
           FROM app_bootstrap.cleanup_expired_unverified_users()`,
        );
    const row = res.rows[0];
    return {
      deletedUsers: Number(row?.deleted_users ?? 0),
      deletedPendingMetadata: Number(row?.deleted_pending_metadata ?? 0),
    };
  });
}

export type TrialLifecycleMilestone = "expiry_14d" | "purge_30d" | "purge_7d";

export interface DueTrialLifecycleReminder {
  readonly ownerUserId: Id;
  readonly email: string;
  readonly name: string | null;
  readonly signupLocale: string | null;
  readonly expiresAt: string;
  readonly graceUntil: string | null;
  readonly milestone: TrialLifecycleMilestone;
}

export async function listDueTrialLifecycleReminders(
  options: { readonly now?: Date; readonly db?: BootstrapDb } = {},
): Promise<DueTrialLifecycleReminder[]> {
  return await withBootstrapTx(options.db, async (client) => {
    const res = options.now
      ? await client.query<{
          owner_user_id: string;
          email: string;
          name: string | null;
          signup_locale: string | null;
          expires_at: Date | string;
          grace_until: Date | string | null;
          milestone: string;
        }>(
          `SELECT owner_user_id, email, name, signup_locale, expires_at, grace_until, milestone
           FROM app_bootstrap.list_due_trial_lifecycle_reminders($1::timestamptz)`,
          [options.now.toISOString()],
        )
      : await client.query<{
          owner_user_id: string;
          email: string;
          name: string | null;
          signup_locale: string | null;
          expires_at: Date | string;
          grace_until: Date | string | null;
          milestone: string;
        }>(
          `SELECT owner_user_id, email, name, signup_locale, expires_at, grace_until, milestone
           FROM app_bootstrap.list_due_trial_lifecycle_reminders()`,
        );

    return res.rows.map((row) => ({
      ownerUserId: row.owner_user_id,
      email: row.email,
      name: row.name,
      signupLocale: row.signup_locale,
      expiresAt:
        row.expires_at instanceof Date
          ? row.expires_at.toISOString()
          : String(row.expires_at),
      graceUntil:
        row.grace_until instanceof Date
          ? row.grace_until.toISOString()
          : row.grace_until !== null
            ? String(row.grace_until)
            : null,
      milestone: row.milestone as TrialLifecycleMilestone,
    }));
  });
}

export async function markTrialLifecycleReminderSent(
  params: {
    readonly ownerUserId: Id;
    readonly milestone: TrialLifecycleMilestone;
    readonly sentAt?: Date;
    readonly expectedDeadline?: Date | string;
  },
  db?: BootstrapDb,
): Promise<boolean> {
  if (!isUuid(params.ownerUserId)) {
    throw new RangeError("Invalid ownerUserId: expected UUID");
  }
  const sentAtIso = (params.sentAt ?? new Date()).toISOString();
  const expectedDeadlineIso =
    params.expectedDeadline instanceof Date
      ? params.expectedDeadline.toISOString()
      : params.expectedDeadline ?? null;
  return await withBootstrapTx(db, async (client) => {
    const res = await client.query<{ marked: boolean }>(
      `SELECT app_bootstrap.mark_trial_lifecycle_reminder_sent(
         $1::uuid, $2::text, $3::timestamptz, $4::timestamptz
       ) AS marked`,
      [params.ownerUserId, params.milestone, sentAtIso, expectedDeadlineIso],
    );
    return res.rows[0]?.marked === true;
  });
}

export const claimTrialLifecycleReminder = markTrialLifecycleReminderSent;

export interface PendingStorageDeleteRow {
  readonly id: Id;
  readonly storageKey: string;
  readonly attempts: number;
}

export async function listDuePendingStorageDeletes(
  options: {
    readonly limit?: number;
    readonly now?: Date;
    readonly storageKeys?: readonly string[];
    readonly db?: BootstrapDb;
  } = {},
): Promise<PendingStorageDeleteRow[]> {
  return await withBootstrapTx(options.db, async (client) => {
    const res = await client.query<{
      id: string;
      storage_key: string;
      attempts: number;
    }>(
      `SELECT id::text AS id, storage_key, attempts
       FROM app_bootstrap.list_due_pending_storage_deletes(
         $1::integer,
         $2::timestamptz,
         $3::text[]
       )`,
      [
        options.limit ?? 100,
        (options.now ?? new Date()).toISOString(),
        options.storageKeys ? [...options.storageKeys] : null,
      ],
    );
    return res.rows.map((row) => ({
      id: row.id,
      storageKey: row.storage_key,
      attempts: Number(row.attempts ?? 0),
    }));
  });
}

export async function completePendingStorageDelete(
  id: Id,
  db?: BootstrapDb,
): Promise<boolean> {
  if (!isUuid(id)) {
    throw new RangeError("Invalid pending storage delete id: expected UUID");
  }
  return await withBootstrapTx(db, async (client) => {
    const res = await client.query<{ deleted: boolean }>(
      "SELECT app_bootstrap.complete_pending_storage_delete($1::uuid) AS deleted",
      [id],
    );
    return res.rows[0]?.deleted === true;
  });
}

export async function failPendingStorageDelete(
  params: {
    readonly id: Id;
    readonly error: string | null;
    readonly now?: Date;
  },
  db?: BootstrapDb,
): Promise<void> {
  if (!isUuid(params.id)) {
    throw new RangeError("Invalid pending storage delete id: expected UUID");
  }
  await withBootstrapTx(db, async (client) => {
    await client.query(
      `SELECT app_bootstrap.fail_pending_storage_delete(
         $1::uuid,
         $2::text,
         $3::timestamptz
       )`,
      [
        params.id,
        params.error,
        (params.now ?? new Date()).toISOString(),
      ],
    );
  });
}

export async function withPendingStorageDeletesLock<T>(
  db: BootstrapDb | undefined,
  fn: () => Promise<T>,
): Promise<{ readonly acquired: true; readonly value: T } | { readonly acquired: false }> {
  const pool = db ?? (await getDefaultBootstrapPool());
  const client = await pool.connect();
  let acquired = false;
  let destroyClient = false;
  try {
    await client.query("SET ROLE tresorium_bootstrap");
    const lockRes = await client.query<{ acquired: boolean }>(
      "SELECT app_bootstrap.try_lock_pending_storage_deletes() AS acquired",
    );
    acquired = lockRes.rows[0]?.acquired === true;
    if (!acquired) {
      return { acquired: false };
    }
    const value = await fn();
    return { acquired: true, value };
  } catch (err) {
    destroyClient = true;
    throw err;
  } finally {
    if (acquired) {
      try {
        await client.query(
          "SELECT app_bootstrap.unlock_pending_storage_deletes()",
        );
      } catch {
        destroyClient = true;
      }
    }
    if (!destroyClient) {
      try {
        await client.query("RESET ROLE");
      } catch {
        destroyClient = true;
      }
    }
    client.release(destroyClient);
  }
}

export async function provisionOwnerWorkspaceIfEntitled(
  userId: Id,
  db?: BootstrapDb,
): Promise<boolean> {
  if (!isUuid(userId)) {
    throw new RangeError("Invalid userId: expected UUID");
  }
  return await withBootstrapTx(db, async (client) => {
    const res = await client.query<{ provisioned: boolean }>(
      "SELECT app_bootstrap.provision_owner_workspace_if_entitled($1::uuid) AS provisioned",
      [userId],
    );
    return res.rows[0]?.provisioned === true;
  });
}

export async function withTrialLifecycleRemindersLock<T>(
  db: BootstrapDb | undefined,
  fn: () => Promise<T>,
): Promise<{ readonly acquired: true; readonly value: T } | { readonly acquired: false }> {
  const pool = db ?? (await getDefaultBootstrapPool());
  const client = await pool.connect();
  let acquired = false;
  let destroyClient = false;
  try {
    await client.query("SET ROLE tresorium_bootstrap");
    const lockRes = await client.query<{ acquired: boolean }>(
      "SELECT app_bootstrap.try_lock_trial_lifecycle_reminders() AS acquired",
    );
    acquired = lockRes.rows[0]?.acquired === true;
    if (!acquired) {
      return { acquired: false };
    }
    const value = await fn();
    return { acquired: true, value };
  } catch (err) {
    destroyClient = true;
    throw err;
  } finally {
    if (acquired) {
      try {
        await client.query(
          "SELECT app_bootstrap.unlock_trial_lifecycle_reminders()",
        );
      } catch {
        destroyClient = true;
      }
    }
    if (!destroyClient) {
      try {
        await client.query("RESET ROLE");
      } catch {
        destroyClient = true;
      }
    }
    client.release(destroyClient);
  }
}
