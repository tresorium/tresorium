import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  TextWriter,
  Uint8ArrayReader,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { accountantPack } from "../../apps/api/src/accountantPack.js";
import { getTodayInTimeZone } from "../../apps/api/src/accounts.js";
import { grantAllowance } from "../../apps/api/src/allowances.js";
import { getAssetTco, linkAssetParts } from "../../apps/api/src/assetCosts.js";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import { connectBroker } from "../../apps/api/src/brokerConnections.js";
import { createBusinessWorkspaceDetailed } from "../../apps/api/src/business.js";
import { listVaultItems, saveVaultItem } from "../../apps/api/src/emergency.js";
import { upsertPortfolioPlan } from "../../apps/api/src/portfolioPlans.js";
import { executeM3v2ReportTool } from "../../apps/api/src/reportTools.js";
import { upsertBusinessReservesForPeriod } from "../../apps/api/src/reserves.js";
import {
  enqueueContractReminderJob,
  ensureContractRemindJobHandlerRegistered,
} from "../../apps/api/src/contractJobs.js";
import {
  createContract,
  createContractPayment,
  updateContractReminders,
} from "../../apps/api/src/contracts.js";
import { getDataHealth } from "../../apps/api/src/dataHealth.js";
import {
  replaceDocumentLinks,
  saveReceiptItems,
} from "../../apps/api/src/documents/match.js";
import {
  createDiskStorageBackend,
  put as putDocument,
} from "../../apps/api/src/documents/store.js";
import { createVehicleEnergy } from "../../apps/api/src/energy.js";
import { exportAll } from "../../apps/api/src/export.js";
import {
  acceptInvite,
  changeRole,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { receiveInbox } from "../../apps/api/src/inbox.js";
import { acceptInbox } from "../../apps/api/src/inboxBookings.js";
import {
  getPersonalInflation,
  getPersonalInflationResponse,
  putPersonalInflationBasket,
  revokePersonalInflationConsent,
} from "../../apps/api/src/inflation.js";
import {
  CONTRACT_REMIND_JOB_KIND,
  runJobWithResult,
  tickSchedules,
} from "../../apps/api/src/jobs.js";
import { settleClaims } from "../../apps/api/src/loanSettlements.js";
import {
  createOkiAccountInTx,
  createOkiStatementInTx,
  getOkiSummary,
} from "../../apps/api/src/oki.js";
import {
  createLocalParty,
  createPersonalLoans,
} from "../../apps/api/src/personalLoans.js";
import {
  addProjectPart,
  createProject,
  getProjectStatus,
} from "../../apps/api/src/projects.js";
import {
  getPropertyCosts,
  putPropertyUsage,
} from "../../apps/api/src/propertyCosts.js";
import {
  createRentalDeposit,
  createRentDue,
  createRentReceipt,
  getRentalPerformance,
  getRentalTaxYearPayload,
  upsertRentalTaxYear,
} from "../../apps/api/src/rental.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { applyPack } from "../../apps/api/src/rulePacks.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { visibleScopes } from "../../apps/api/src/visibility.js";
import {
  addCalendarDays,
  type Ctx,
  type Day,
  ForbiddenError,
  type Id,
  type ModuleKey,
  type Period,
  post,
  READONLY_AI_TOOL_NAMES,
  type Scope,
  setEnabledModules,
  type View,
} from "../../packages/core/src/index.js";
import { SKILL_NAMES } from "../../packages/skills/index.js";
import { classifyWithOrigin, loadActiveScopeRules } from "../../packages/core/src/rules.js";
import {
  plMerchantsRulePack,
  registerPlCountryPack,
} from "../../packages/country-packs/pl/index.js";
import {
  getDefaultMigrationsDir,
  loadMigrationFiles,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

export type WaveId = "A" | "B" | "C" | "D" | "E";

export const WAVE_TARGET_MIGRATIONS: Readonly<Record<WaveId, number>> =
  Object.freeze({
    A: 39,
    B: 46,
    C: 52,
    D: 55,
    E: 60,
  });

const VALID_WAVES: ReadonlySet<string> = new Set(["A", "B", "C", "D", "E"]);

async function collectAsyncIterable(
  iterable: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function assertZipContainsNoPatSecrets(
  zipBytes: Uint8Array,
  forbiddenNeedles: readonly string[],
  label: string,
): Promise<void> {
  // Check raw ZIP container bytes first
  const rawUtf8 = Buffer.from(zipBytes).toString("utf8");
  for (const needle of forbiddenNeedles) {
    assert.equal(
      rawUtf8.includes(needle),
      false,
      `${label}: raw ZIP bytes unexpectedly contained forbidden secret/token marker "${needle}"`,
    );
  }

  // Decompress and inspect EVERY ZIP entry name and content
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    for (const entry of entries) {
      const lowerName = entry.filename.toLowerCase();
      assert.equal(
        lowerName.includes("personal_access_tokens"),
        false,
        `${label}: ZIP unexpectedly exported personal_access_tokens entry (${entry.filename})`,
      );
      assert.equal(
        lowerName.startsWith("auth.") || lowerName.includes("/auth."),
        false,
        `${label}: ZIP unexpectedly exported auth schema entry (${entry.filename})`,
      );
      if (!entry.directory && typeof entry.getData === "function") {
        const text = await entry.getData(new TextWriter());
        for (const needle of forbiddenNeedles) {
          assert.equal(
            text.includes(needle),
            false,
            `${label}: ZIP entry "${entry.filename}" unexpectedly contained forbidden PAT marker "${needle}"`,
          );
        }
      }
    }
  } finally {
    await reader.close();
  }
}

function createWaveSamplePdf(marker: string): Buffer {
  return Buffer.from(
    [
      "%PDF-1.4",
      `% ${marker}`,
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj",
      "xref",
      "0 4",
      "0000000000 65535 f ",
      "trailer << /Size 4 /Root 1 0 R >>",
      "startxref",
      "190",
      "%%EOF",
      "",
    ].join("\n"),
    "utf8",
  );
}

function buildTempMigrationsCopy(maxVersion: number, label: string): string {
  const srcDir = getDefaultMigrationsDir();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `tresorium-${label}-`));
  try {
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".sql")) continue;
      const match = /^(\d+)_/.exec(entry.name);
      if (!match) continue;
      const version = Number.parseInt(match[1]!, 10);
      if (version >= 1 && version <= maxVersion) {
        fs.copyFileSync(
          path.join(srcDir, entry.name),
          path.join(tmpDir, entry.name),
        );
      }
    }
    return tmpDir;
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Reusable M3v2 wave acceptance harness (`checkWave('A' | 'B' | 'C' | 'D' | 'E')`):
 * 1. Copies migrations `001`–`028` into a temporary directory, boots a fresh
 *    ephemeral PG 18.7 database, runs `migrate()` on `001`–`028`, and seeds
 *    representative M3 baseline data (owner + partner household, private &
 *    shared accounts/transactions, pre-upgrade module configuration).
 * 2. Upgrades in-place against the real `packages/db/migrations` up to the
 *    wave's target migration (`039` for Wave A) and verifies zero checksum
 *    drift and strict opt-in preservation (`enabled_modules` & `revision` unchanged).
 * 3. Verifies active membership `epoch` enforcement (revoking membership bumps
 *    epoch and blocks stale-epoch `withScope` queries AND stale backfill `publish`).
 * 4. Verifies strict view isolation (`mine`, `ours`, `all`) across accounts,
 *    transactions, `getDataHealth(tx, view, period)`, and `getOkiSummary(tx, ctx, year)`
 *    (shared `view === 'ours'` never exposes private statements or private accounts;
 *    owner never sees partner's private data in any view).
 * 5. Verifies full double round-trip: `exportAll` -> `planRestore` ->
 *    `restoreArchive` -> second `exportAll` -> `planRestore` -> `restoreArchive`
 *    preserving identical account balances, category assignments, and OKI tax bases.
 */
export async function checkWave(wave: WaveId): Promise<void> {
  if (!VALID_WAVES.has(wave)) {
    throw new Error(`Unknown M3v2 wave "${String(wave)}"; expected A..E`);
  }

  registerPlCountryPack();

  const targetVersion = WAVE_TARGET_MIGRATIONS[wave];
  const allDiskMigrations = await loadMigrationFiles(getDefaultMigrationsDir());
  const maxDiskVersion = allDiskMigrations.reduce(
    (max, m) => Math.max(max, m.version),
    0,
  );
  if (maxDiskVersion < targetVersion) {
    throw new Error(
      `Wave ${wave} requires migrations up to ${String(targetVersion).padStart(3, "0")}, ` +
        `but packages/db/migrations currently reaches ${String(maxDiskVersion).padStart(3, "0")}.`,
    );
  }

  const tempDirsToClean: string[] = [];
  let db: TestDatabase | null = null;

  try {
    // 1. Copy ONLY migrations 001..028 to a temporary directory and migrate fresh PG 18.7 DB
    const dir028 = buildTempMigrationsCopy(28, `wave-${wave.toLowerCase()}-028`);
    tempDirsToClean.push(dir028);

    db = await createTestDatabase();
    const dbUrl = await db.createFreshDatabase();

    const preMig = await migrate({
      connectionString: dbUrl,
      migrationsDir: dir028,
    });
    assert.equal(preMig.appliedVersions.length, 28);
    assert.equal(preMig.appliedVersions[0], 1);
    assert.equal(preMig.appliedVersions[27], 28);

    const adminPool = db.createPool(dbUrl);
    const appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    const bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    const auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );
    const authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
    );
    const workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"], dbUrl),
    );

    // 2. Seed representative M3 baseline data BEFORE running M3v2 migrations (029+)
    const ownerUserId: Id = crypto.randomUUID();
    const partnerUserId: Id = crypto.randomUUID();

    await authPool.query(
      `INSERT INTO auth."user" (id, name, email, "emailVerified")
       VALUES
         ($1::uuid, 'Wave Owner', $2::text, true),
         ($3::uuid, 'Wave Partner', $4::text, true)`,
      [
        ownerUserId,
        `wave-${wave.toLowerCase()}-owner@example.test`,
        partnerUserId,
        `wave-${wave.toLowerCase()}-partner@example.test`,
      ],
    );

    const hh = await createHouseholdWorkspace(
      ownerUserId,
      {
        name: `Wave ${wave} Upgrade Baseline`,
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const workspaceId = hh.workspace.id;
    const ownerCtx: Ctx = {
      workspace_id: workspaceId,
      user_id: ownerUserId,
      role: "owner",
    };

    // Enable household before inviting partner, and advance workspace revision to verify preservation
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["household","country_packs"]'::jsonb,
           revision = 4
       WHERE id = $1::uuid`,
      [workspaceId],
    );

    const inviteToken = await invite(
      ownerCtx,
      `wave-${wave.toLowerCase()}-partner@example.test`,
      "member",
      { pool: appPool, auditDb: auditPool },
    );
    const accepted = await acceptInvite(partnerUserId, inviteToken, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    assert.equal(accepted.workspaceId, workspaceId);

    const partnerCtx: Ctx = {
      workspace_id: workspaceId,
      user_id: partnerUserId,
      role: "member",
    };

    // Resolve private scopes & shared scope
    const ownerPrivateScope: Scope = {
      workspace_id: workspaceId,
      scope_id: hh.privateScopeId,
      owner_user_id: ownerUserId,
      visibility: "private",
    };
    const sharedScope: Scope = {
      workspace_id: workspaceId,
      scope_id: hh.sharedScopeId,
      owner_user_id: ownerUserId,
      visibility: "shared",
    };
    const partnerPrivateScopeRes = await adminPool.query<{ id: Id }>(
      `SELECT id
       FROM public.scopes
       WHERE workspace_id = $1::uuid
         AND owner_user_id = $2::uuid
         AND visibility = 'private'
       LIMIT 1`,
      [workspaceId, partnerUserId],
    );
    const partnerPrivateScope: Scope = {
      workspace_id: workspaceId,
      scope_id: partnerPrivateScopeRes.rows[0]!.id,
      owner_user_id: partnerUserId,
      visibility: "private",
    };

    // Seed baseline M3 accounts (owner private, shared, partner private) on schema 028
    const insertBaselineAccount = async (
      scope: Scope,
      name: string,
      openingMinor: bigint,
    ): Promise<Id> => {
      const res = await adminPool.query<{ id: Id }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::text, 'checking', 'PLN', $6::bigint, '2025-01-01'::date
         )
         RETURNING id`,
        [
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          name,
          openingMinor.toString(10),
        ],
      );
      return res.rows[0]!.id;
    };

    const ownerPrivAccId = await insertBaselineAccount(
      ownerPrivateScope,
      "Owner Private ROR",
      500_000n,
    );
    const sharedAccId = await insertBaselineAccount(
      sharedScope,
      "Household Shared ROR",
      1_000_000n,
    );
    const partnerPrivAccId = await insertBaselineAccount(
      partnerPrivateScope,
      "Partner Private ROR",
      300_000n,
    );

    // Seed baseline M3 posted transactions prior to upgrade (strictly schema 028 columns,
    // before migration 032 adds `posting_kind`)
    const insertBaselineTx = async (
      scope: Scope,
      accountId: Id,
      bookedOn: Day,
      amountMinor: bigint,
      payee: string,
      title: string,
      sourceId: string,
    ): Promise<void> => {
      await adminPool.query(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, occurred_on,
           amount_minor, currency, base_amount_minor, base_currency,
           payee, title, source, source_id, status
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, $6::date, $6::date,
           $7::bigint, 'PLN', $7::bigint, 'PLN',
           $8::text, $9::text, 'manual', $10::text, 'posted'
         )`,
        [
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          accountId,
          bookedOn,
          amountMinor.toString(10),
          payee,
          title,
          sourceId,
        ],
      );
    };

    await insertBaselineTx(
      ownerPrivateScope,
      ownerPrivAccId,
      "2025-02-10",
      -4_299n,
      "BIEDRONKA 101 WARSZAWA",
      "Zakupy prywatne",
      "wave-m3-priv-1",
    );
    await insertBaselineTx(
      sharedScope,
      sharedAccId,
      "2025-02-11",
      -12_500n,
      "PKN ORLEN STACJA 22",
      "Paliwo wspolne",
      "wave-m3-shared-1",
    );
    await insertBaselineTx(
      partnerPrivateScope,
      partnerPrivAccId,
      "2025-02-12",
      -9_999n,
      "Partner Secret Merchant",
      "Partner Private Expense",
      "wave-m3-partner-1",
    );

    const identityQuote = {
      instrument: "PLN/PLN",
      currency: "PLN" as const,
      value: { n: 1n, d: 1n },
      at: "2025-03-05T00:00:00.000Z",
      source: "identity",
      basis: "fixing" as const,
    };

    // 3. Upgrade in-place from 028 -> targetVersion (039 for Wave A)
    let targetMigDir = getDefaultMigrationsDir();
    if (maxDiskVersion > targetVersion) {
      targetMigDir = buildTempMigrationsCopy(
        targetVersion,
        `wave-${wave.toLowerCase()}-target-${targetVersion}`,
      );
      tempDirsToClean.push(targetMigDir);
    }

    const postMig = await migrate({
      connectionString: dbUrl,
      migrationsDir: targetMigDir,
    });
    assert.equal(postMig.appliedVersions[0], 1);
    assert.equal(
      postMig.appliedVersions[postMig.appliedVersions.length - 1],
      targetVersion,
    );
    assert.equal(postMig.appliedVersions.length, targetVersion);

    // Upgrade MUST NOT modify existing enabled_modules or workspace revision,
    // and MUST backfill M3 accounts (opening_state='known') and transactions (posting_kind='ordinary').
    const wsAfterUpgrade = await adminPool.query<{
      enabled_modules: unknown;
      revision: string;
    }>(
      `SELECT enabled_modules, revision::text AS revision
       FROM public.workspaces
       WHERE id = $1::uuid`,
      [workspaceId],
    );
    assert.deepEqual(wsAfterUpgrade.rows[0], {
      enabled_modules: ["household", "country_packs"],
      revision: "4",
    });

    const upgradedTxCheck = await adminPool.query<{ posting_kind: string }>(
      `SELECT DISTINCT posting_kind FROM public.transactions WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    assert.deepEqual(upgradedTxCheck.rows, [{ posting_kind: "ordinary" }]);
    const upgradedAccCheck = await adminPool.query<{ opening_state: string }>(
      `SELECT DISTINCT opening_state FROM public.accounts WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    assert.deepEqual(upgradedAccCheck.rows, [{ opening_state: "known" }]);

    // When later waves have already added migrations beyond targetVersion, bring the DB
    // forward to current disk head after verifying the exact targetVersion upgrade state so
    // current apps/api services (getDataHealth, exportAll, restoreArchive) match schema head
    // while proving subsequent wave migrations ALSO preserve enabled_modules & revision.
    if (maxDiskVersion > targetVersion) {
      const headMig = await migrate({
        connectionString: dbUrl,
        migrationsDir: getDefaultMigrationsDir(),
      });
      assert.equal(
        headMig.appliedVersions[headMig.appliedVersions.length - 1],
        maxDiskVersion,
      );
      const wsAfterHead = await adminPool.query<{
        enabled_modules: unknown;
        revision: string;
      }>(
        `SELECT enabled_modules, revision::text AS revision
         FROM public.workspaces
         WHERE id = $1::uuid`,
        [workspaceId],
      );
      assert.deepEqual(wsAfterHead.rows[0], {
        enabled_modules: ["household", "country_packs"],
        revision: "4",
      });
    }

    // 4. Enable Wave A (+ Wave B >= 46, + Wave C >= 52, + Wave D >= 55, + Wave E >= 60) modules explicitly
    const hasWaveB = targetVersion >= 46;
    const hasWaveC = targetVersion >= 52;
    const hasWaveD = targetVersion >= 55;
    const hasWaveE = targetVersion >= 60;
    const enabledWaveModules: ModuleKey[] = hasWaveE
      ? [
          "household",
          "country_packs",
          "investments_net_worth",
          "data_health",
          "subscriptions_cards",
          "receipts_invoices",
          "inbox",
          "projects",
          "personal_loans",
          "contracts",
          "asset_costs",
          "personal_inflation",
          "portfolio_planning",
          "broker_sync",
          "emergency_vault",
          "family_allowances",
        ]
      : hasWaveD
        ? [
            "household",
            "country_packs",
            "investments_net_worth",
            "data_health",
            "subscriptions_cards",
            "receipts_invoices",
            "inbox",
            "projects",
            "personal_loans",
            "contracts",
            "asset_costs",
            "personal_inflation",
            "portfolio_planning",
            "broker_sync",
          ]
      : hasWaveC
        ? [
            "household",
            "country_packs",
            "investments_net_worth",
            "data_health",
            "subscriptions_cards",
            "receipts_invoices",
            "inbox",
            "projects",
            "personal_loans",
            "contracts",
            "asset_costs",
            "personal_inflation",
          ]
        : hasWaveB
          ? [
              "household",
              "country_packs",
              "investments_net_worth",
              "data_health",
              "subscriptions_cards",
              "inbox",
              "projects",
              "personal_loans",
              "contracts",
            ]
          : [
              "household",
              "country_packs",
              "investments_net_worth",
              "data_health",
            ];
    await withScope(
      ownerCtx,
      (tx) => setEnabledModules(tx, enabledWaveModules),
      { pool: appPool },
    );

    // Install pl-merchants starter pack in shared scope and post a categorized shared expense
    await withScope(
      ownerCtx,
      async (tx) => {
        const applied = await applyPack(
          tx,
          sharedScope,
          plMerchantsRulePack,
          "install",
          {
            createMissingCategories: true,
            locale: "pl",
            applyToUncategorized: true,
          },
        );
        assert.ok(applied.added > 0, "Expected starter pack rules to be installed");

        const activeRules = await loadActiveScopeRules(
          tx,
          sharedScope.workspace_id,
          sharedScope.scope_id,
        );
        const spotifyRow = {
          sourceId: "wave-a-spotify-1",
          booked: "2025-03-05" as Day,
          occurred: "2025-03-05" as Day,
          amount: { minor: -2_999n, currency: "PLN" as const },
          payee: "SPOTIFY AB STOCKHOLM",
          title: "Spotify Family PLN",
        };
        const hit = classifyWithOrigin(spotifyRow, sharedAccId, activeRules);
        assert.ok(hit !== null, "Expected pl-merchants to classify Spotify row");
        await post(tx, sharedAccId, spotifyRow, identityQuote, {
          categoryId: hit.categoryId,
        });

        // Mark owner private account opening state as unknown (technical 0 in SQL per 031 constraint)
        // to verify private data_health issue never leaks to 'ours'
        await tx.client.query(
          `UPDATE public.accounts
           SET opening_state = 'unknown',
               opening_balance_minor = 0
           WHERE id = $1::uuid`,
          [ownerPrivAccId],
        );

        // Seed two committed import batches + confirmed statement coverage on shared account
        // with an intentional gap [2025-02-01..2025-02-28]
        const covBatchRes = await tx.client.query<{ id: Id }>(
          `INSERT INTO public.import_batches (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, format, parser_id, input_hash,
             status, row_count, expires_at, committed_at
           )
           VALUES
             (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, 'csv', 'pl-mbank', repeat('a', 64),
               'committed', 1, now() + interval '1 hour', now()
             ),
             (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, 'csv', 'pl-mbank', repeat('b', 64),
               'committed', 1, now() + interval '1 hour', now()
             )
           RETURNING id`,
          [workspaceId, sharedScope.scope_id, ownerUserId, sharedAccId],
        );
        const janBatchId = covBatchRes.rows[0]!.id;
        const marBatchId = covBatchRes.rows[1]!.id;

        await tx.client.query(
          `INSERT INTO public.statement_coverage (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, batch_id, from_day, to_day, confirmed
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2025-01-01'::date, '2025-01-31'::date, true),
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $6::uuid, '2025-03-01'::date, '2025-03-31'::date, true)`,
          [
            workspaceId,
            sharedScope.scope_id,
            ownerUserId,
            sharedAccId,
            janBatchId,
            marBatchId,
          ],
        );

        // Seed Owner's private OKI brokerage portfolio + private OKI-IN statement
        const portRes = await tx.client.query<{
          id: Id;
          created_at: Date | string;
          updated_at: Date | string;
          revision: string;
        }>(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, broker_name, currency, tax_wrapper, asset_class
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'Wave OKI Private', 'XTB', 'PLN', 'oki', 'etf'
           )
           RETURNING id, created_at, updated_at, revision::text AS revision`,
          [workspaceId, ownerPrivateScope.scope_id, ownerUserId],
        );
        const portRow = portRes.rows[0]!;
        const okiPortfolioRecord = {
          id: portRow.id,
          workspaceId,
          scopeId: ownerPrivateScope.scope_id,
          ownerUserId,
          visibility: "private" as const,
          name: "Wave OKI Private",
          taxWrapper: "oki" as const,
          assetClass: "etf" as const,
          currency: "PLN" as const,
          brokerName: "XTB",
          settlementAccountId: null,
          notes: null,
          archivedAt: null,
          createdAt: new Date(portRow.created_at).toISOString(),
          updatedAt: new Date(portRow.updated_at).toISOString(),
          revision: BigInt(portRow.revision),
        };

        await createOkiAccountInTx(tx, ownerCtx, okiPortfolioRecord, {
          taxpayerId: ownerUserId,
          taxpayerConfirmed: true,
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: "2027-01-01",
          fundException: false,
        });

        await createOkiStatementInTx(tx, ownerCtx, 2027, {
          institutionRef: "XTB",
          accountRef: "Wave OKI Private",
          statementKind: "oki_in",
          meanSMinor: "2500000",
          meanIMinor: "7700000",
          meanNMinor: "0",
          source: "OKI-IN 2027 v1 (Wave A)",
          confirmed: true,
        });
      },
      { pool: appPool },
    );

    // 4b. Wave B domain artifacts (Inbox + write:inbox PAT, Projects, Personal Loans/IOU, Contracts + Payments + Reminders)
    const patSecret = `trs_pat_waveb_secret_${crypto.randomBytes(8).toString("hex")}`;
    const patPrefix = patSecret.slice(0, 16);
    const patHash = crypto.createHash("sha256").update(patSecret, "utf8").digest("hex");

    let waveBPrivateProjectId: Id | null = null;
    let waveBSharedProjectId: Id | null = null;
    let waveBPrivateContractId: Id | null = null;
    let waveBSharedContractId: Id | null = null;
    let waveBPrivateClaimId: Id | null = null;
    let waveBPrivatePartyId: Id | null = null;
    let waveBInboxEventId: Id | null = null;
    let partnerRemindJobId: Id | null = null;
    let partnerPrivateContractId: Id | null = null;

    if (hasWaveB) {
      ensureContractRemindJobHandlerRegistered();

      // Mint a real isolated write:inbox PAT in auth.personal_access_tokens (MUST NEVER appear in export ZIP!)
      const ownerEpochRes = await adminPool.query<{ epoch: string }>(
        `SELECT epoch::text AS epoch
         FROM public.memberships
         WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
        [workspaceId, ownerUserId],
      );
      const ownerEpoch = BigInt(ownerEpochRes.rows[0]!.epoch);

      const patInsertRes = await authPool.query<{ id: Id }>(
        `INSERT INTO auth.personal_access_tokens (
           user_id, workspace_id, name, token_prefix, token_hash,
           scopes, expires_at, inbox_source
         )
         VALUES (
           $1::uuid, $2::uuid, 'Wave B MacroDroid Inbox PAT', $3::text, $4::text,
           ARRAY['write:inbox']::text[], now() + interval '90 days', 'macrodroid'
         )
         RETURNING id`,
        [ownerUserId, workspaceId, patPrefix, patHash],
      );
      const inboxPatId = patInsertRes.rows[0]!.id;

      // Seed Inbox alias, ingest 2 private events, accept #1 into ledger booking;
      // seed Private & Shared Projects + expense part;
      // seed Local Party + Personal Loan claim + bank settlement;
      // seed Private Policy + payment + custom reminder offsets + Shared Contract.
      const remindJobId = await withScope(
        ownerCtx,
        async (tx) => {
          // 1) Inbox alias + 2 ingested events + 1 accepted booking
          await tx.client.query(
            `INSERT INTO public.inbox_aliases (
               workspace_id, scope_id, owner_user_id, visibility, alias, account_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'owner-card', $4::uuid)`,
            [workspaceId, ownerPrivateScope.scope_id, ownerUserId, ownerPrivAccId],
          );

          const inboxAuth = {
            ctx: ownerCtx,
            patId: inboxPatId,
            source: "macrodroid",
            epoch: ownerEpoch,
          };
          await receiveInbox(tx, inboxAuth, "wave-b-inbox-1", {
            amountMinor: "-4500",
            currency: "PLN",
            accountAlias: "owner-card",
            merchant: "Wave B Bakery",
            source: "macrodroid",
            externalEventId: "wave-b-ext-1",
            occurredAt: "2025-03-10T10:15:00.000Z",
          });
          await receiveInbox(tx, inboxAuth, "wave-b-inbox-2", {
            amountMinor: "-1999",
            currency: "PLN",
            accountAlias: "owner-card",
            merchant: "Wave B Coffee",
            source: "macrodroid",
            externalEventId: "wave-b-ext-2",
            occurredAt: "2025-03-11T09:00:00.000Z",
          });

          const evRes = await tx.client.query<{ id: Id; revision: string }>(
            `SELECT id, revision::text AS revision
             FROM public.inbox_events
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND merchant = 'Wave B Bakery'
             LIMIT 1`,
          );
          const ev = evRes.rows[0]!;
          waveBInboxEventId = ev.id;
          await acceptInbox(
            tx,
            ownerCtx,
            ev.id,
            ownerPrivAccId,
            BigInt(ev.revision),
            identityQuote,
          );

          // 2) Projects (private + shared) + actual expense part
          const privProj = await createProject(tx, ownerCtx, {
            visibility: "private",
            name: "Wave B Private Kitchen",
            currency: "PLN",
            budgetMinor: "500000",
            startsOn: "2025-03-01",
            endsOn: "2025-06-30",
            status: "active",
            excludeTypical: true,
          });
          waveBPrivateProjectId = privProj.id;

          const sharedProj = await createProject(tx, ownerCtx, {
            visibility: "shared",
            name: "Wave B Shared Trip",
            currency: "PLN",
            budgetMinor: "300000",
            startsOn: "2025-03-01",
            endsOn: "2025-05-31",
            status: "active",
            excludeTypical: false,
          });
          waveBSharedProjectId = sharedProj.id;

          const projTxId = await post(
            tx,
            ownerPrivAccId,
            {
              sourceId: "wave-b-proj-tx-1",
              booked: "2025-03-12",
              occurred: "2025-03-12",
              amount: { minor: -120000n, currency: "PLN" },
              payee: "Castorama",
              title: "Kitchen countertop",
            },
            identityQuote,
          );
          const identityProjLeg = {
            from: "PLN" as const,
            to: "PLN" as const,
            n: 1n,
            d: 1n,
            source: "identity",
            asOf: "2025-03-12" as Day,
          };
          await addProjectPart(
            tx,
            privProj.id,
            {
              partKind: "expense",
              transactionId: projTxId,
              label: "Kitchen countertop",
              occurredOn: "2025-03-12",
              minor: "120000",
              currency: "PLN",
            },
            {
              kind: "actual",
              projectFound: true,
              txFound: true,
              originalCurrency: "PLN",
              projectCurrency: "PLN",
              baseCurrency: "PLN",
              bookedOn: "2025-03-12",
              projectFx: identityProjLeg,
              baseFx: identityProjLeg,
            },
            ownerUserId,
          );

          // 3) Personal Loans / IOU (private party + shared expense claim + partial bank settlement)
          const party = await createLocalParty(tx, ownerCtx, {
            visibility: "private",
            alias: "Wave B Friend",
            note: "Dinner split",
          });
          waveBPrivatePartyId = party.id;

          const iouExpenseTxId = await post(
            tx,
            ownerPrivAccId,
            {
              sourceId: "wave-b-iou-dinner-1",
              booked: "2025-03-14",
              occurred: "2025-03-14",
              amount: { minor: -30000n, currency: "PLN" },
              payee: "Bistro Warszawa",
              title: "Group dinner",
            },
            identityQuote,
          );
          const iouRes = await createPersonalLoans(tx, ownerCtx, {
            visibility: "private",
            kind: "expense",
            partyId: party.id,
            principalMinor: "20000",
            ownMinor: "10000",
            currency: "PLN",
            occurredOn: "2025-03-14",
            transactionId: iouExpenseTxId,
            note: "Friend share",
          });
          const claimId = iouRes.claims[0]!.id;
          waveBPrivateClaimId = claimId;

          const iouRepayTxId = await post(
            tx,
            ownerPrivAccId,
            {
              sourceId: "wave-b-iou-repay-1",
              booked: "2025-03-15",
              occurred: "2025-03-15",
              amount: { minor: 12000n, currency: "PLN" },
              payee: "Wave B Friend",
              title: "BLIK partial repayment",
            },
            identityQuote,
          );
          const balances = await settleClaims(
            tx,
            [
              {
                day: "2025-03-15",
                kind: "bank",
                claimId,
                amount: { minor: 12000n, currency: "PLN" },
                transactionId: iouRepayTxId,
                counterClaimId: null,
                fx: null,
                note: "Partial BLIK",
              },
            ],
            { ctx: ownerCtx },
          );
          assert.equal(balances[0]!.open.minor, 8000n);

          // 4) Contracts / Policies (private policy + payment + reminders, plus shared contract)
          const privPolicy = await createContract(tx, ownerCtx, {
            visibility: "private",
            name: "Wave B Home Policy",
            provider: "PZU",
            policyNumber: "POL-WB-2027",
            kind: "home_insurance",
            startsOn: "2026-04-01",
            endsOn: "2027-03-31",
            autoRenew: true,
            renewalMinor: "120000",
            renewalCurrency: "PLN",
            noticeOpens: "2027-03-01",
            noticeUnit: "days",
            noticeCount: 1,
            noticeOverride: "2027-03-31",
            verified: true,
          });
          waveBPrivateContractId = privPolicy.id;

          await createContractPayment(tx, privPolicy.id, {
            label: "Monthly Home Premium",
            amountMinor: "10000",
            currency: "PLN",
            cadence: "monthly",
            startsOn: "2026-04-01",
            nextDueOn: "2027-01-15",
            obligationEndsOn: "2027-03-31",
          });

          const updatedPolicy = await updateContractReminders(tx, privPolicy.id, {
            expectedRevision: privPolicy.revision,
            openOffsets: [45],
            lastOffsets: [30, 7, 0],
          });

          const todayWarsaw = getTodayInTimeZone("Europe/Warsaw");
          const sharedContract = await createContract(tx, ownerCtx, {
            visibility: "shared",
            name: "Wave B Shared Fiber",
            provider: "Orange",
            kind: "telecom",
            startsOn: addCalendarDays(todayWarsaw, -60),
            endsOn: addCalendarDays(todayWarsaw, 90),
            autoRenew: true,
            noticeOpens: addCalendarDays(todayWarsaw, 45),
            noticeUnit: "days",
            noticeCount: 15,
            verified: true,
          });
          waveBSharedContractId = sharedContract.id;

          const job = await enqueueContractReminderJob(tx, ownerPrivateScope, {
            contractId: privPolicy.id,
            expectedRevision: BigInt(updatedPolicy.revision),
            asOfDay: "2027-01-15",
            dedupeSuffix: "wave-b-seed",
          });
          return job.id;
        },
        { pool: appPool },
      );

      // Run contracts.remind worker job under tresorium_worker -> publishes 1 sent alert
      const seedRemindRes = await runJobWithResult(remindJobId, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      assert.equal(seedRemindRes.outcome, "completed");
      const sentWaveBRes = await adminPool.query<{ id: Id }>(
        `SELECT id FROM public.contract_reminders
         WHERE contract_id = $1::uuid AND status = 'sent'`,
        [waveBPrivateContractId],
      );
      assert.equal(sentWaveBRes.rows.length, 1);

      // Seed Partner private contract + enqueue contracts.remind job BEFORE Partner revocation
      // so Section 6 verifies epoch revocation blocks contracts.remind as well!
      await withScope(
        partnerCtx,
        async (tx) => {
          const partnerPolicy = await createContract(tx, partnerCtx, {
            visibility: "private",
            name: "Partner Private Policy",
            provider: "Warta",
            kind: "auto_insurance",
            startsOn: "2026-04-01",
            endsOn: "2027-03-31",
            noticeOpens: "2027-03-01",
            noticeUnit: "days",
            noticeCount: 1,
            noticeOverride: "2027-03-31",
            verified: true,
          });
          partnerPrivateContractId = partnerPolicy.id;
          const pJob = await enqueueContractReminderJob(tx, partnerPrivateScope, {
            contractId: partnerPolicy.id,
            expectedRevision: BigInt(partnerPolicy.revision),
            asOfDay: "2027-01-15",
            dedupeSuffix: "partner-pre-revoke",
          });
          partnerRemindJobId = pJob.id;
        },
        { pool: appPool },
      );
    }

    // 4c. Wave C domain artifacts (TCO + Vehicle Energy, Property Costs/Usage/Ownership,
    //     Rent Ledger + Deposits, Polish Rental Tax 2026 & 2027, Rental Performance,
    //     Personal Inflation Level 1 + Consented Level 2 Shrinkflation Receipt Basket)
    const waveCDocDir = hasWaveC
      ? fs.mkdtempSync(path.join(os.tmpdir(), "tresorium-wavec-docs-"))
      : null;
    if (waveCDocDir) tempDirsToClean.push(waveCDocDir);
    const waveCDocStorage = waveCDocDir
      ? createDiskStorageBackend(waveCDocDir)
      : undefined;
    const waveCKeyring = hasWaveC
      ? createKeyring({
          activeVersion: 1,
          keys: { 1: crypto.randomBytes(32) },
          authKey: crypto.randomBytes(32),
        })
      : undefined;

    let waveCCarId: Id | null = null;
    let waveCFlatId: Id | null = null;
    const waveCPrivateSku = "WAVEC_SECRET_BUTTER_82";

    if (hasWaveC && waveCDocStorage && waveCKeyring) {
      await withScope(
        ownerCtx,
        async (tx) => {
          // 1) Vehicle property + car loan with principal installment (principal excluded from TCO!)
          //    + fuel expense + vehicle_energy + service expense
          const carRes = await tx.client.query<{ id: Id }>(
            `INSERT INTO public.properties (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_kind, name, currency, acquired_on, acquisition_cost_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'vehicle', 'Wave C Car', 'PLN', '2025-01-01', 6000000)
             RETURNING id`,
            [workspaceId, ownerPrivateScope.scope_id, ownerUserId],
          );
          waveCCarId = carRes.rows[0]!.id;

          const loanRes = await tx.client.query<{ id: Id }>(
            `INSERT INTO public.loans (
               workspace_id, scope_id, owner_user_id, visibility,
               property_id, name, loan_kind, currency,
               principal_minor, current_balance_minor, annual_rate_bps,
               term_months, remaining_months, prepayment_mode,
               scheduled_payment_minor, started_on
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'Wave C Car Loan', 'auto', 'PLN',
               4000000, 3420000, 700,
               48, 47, 'shorten',
               100000, '2025-01-01'
             )
             RETURNING id`,
            [workspaceId, ownerPrivateScope.scope_id, ownerUserId, waveCCarId],
          );
          const carLoanId = loanRes.rows[0]!.id;

          const instTxId = await post(
            tx,
            ownerPrivAccId,
            {
              sourceId: "wave-c-car-inst-1",
              booked: "2025-05-05",
              occurred: "2025-05-05",
              amount: { minor: -100_000n, currency: "PLN" },
              payee: "Auto Bank",
              title: "Car loan installment",
            },
            identityQuote,
          );
          await tx.client.query(
            `INSERT INTO public.installments (
               workspace_id, scope_id, owner_user_id, visibility,
               loan_id, paid_on,
               opening_balance_minor, principal_minor, interest_minor, extra_minor,
               total_minor, outstanding_minor, annual_rate_bps, linked_transaction_id
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, '2025-05-05',
               3500000, 80000, 20000, 0,
               100000, 3420000, 700, $5::uuid
             )`,
            [
              workspaceId,
              ownerPrivateScope.scope_id,
              ownerUserId,
              carLoanId,
              instTxId,
            ],
          );

          const fuelTxId = await post(
            tx,
            ownerPrivAccId,
            {
              sourceId: "wave-c-fuel-1",
              booked: "2025-05-10",
              occurred: "2025-05-10",
              amount: { minor: -30_000n, currency: "PLN" },
              payee: "Orlen Wave C",
              title: "PB95 50L",
            },
            identityQuote,
          );
          await linkAssetParts(
            tx,
            fuelTxId,
            [
              {
                assetId: waveCCarId,
                transactionId: fuelTxId,
                splitId: null,
                minor: 30_000n,
                kind: "fuel",
              },
            ],
            1n,
          );
          await createVehicleEnergy(tx, waveCCarId, {
            transactionId: fuelTxId,
            splitId: null,
            day: "2025-05-10",
            carrier: "fuel",
            quantityAtoms: "50000",
            quantityScale: 3,
            costMinor: "30000",
            currency: "PLN",
            odometerKm: "10000",
            fullFill: true,
            meterReset: false,
          });

          const serviceTxId = await post(
            tx,
            ownerPrivAccId,
            {
              sourceId: "wave-c-service-1",
              booked: "2025-06-15",
              occurred: "2025-06-15",
              amount: { minor: -20_000n, currency: "PLN" },
              payee: "ASO Service",
              title: "Oil and filters",
            },
            identityQuote,
          );
          await linkAssetParts(
            tx,
            serviceTxId,
            [
              {
                assetId: waveCCarId,
                transactionId: serviceTxId,
                splitId: null,
                minor: 20_000n,
                kind: "service",
              },
            ],
            1n,
          );

          // Verify TCO excludes loan principal (80_000n) from operating (50_000n) & financing (20_000n),
          // while cash outflow reflects total cash paid (50_000n + 20_000n + 80_000n = 150_000n)
          const tco = await getAssetTco(tx, waveCCarId, {
            from: "2025-01-01",
            to: "2026-01-01",
          });
          assert.equal(tco.value!.operating, 50_000n);
          assert.equal(tco.value!.financing, 20_000n);
          assert.equal(tco.value!.cash, 150_000n);

          // 2) Shared Real Estate Property + usage/area/ownership + maintenance + CAPEX
          const flatRes = await tx.client.query<{ id: Id }>(
            `INSERT INTO public.properties (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_kind, name, currency, acquired_on, acquisition_cost_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'real_estate', 'Wave C Flat', 'PLN', '2025-01-01', 50000000)
             RETURNING id`,
            [workspaceId, sharedScope.scope_id, ownerUserId],
          );
          waveCFlatId = flatRes.rows[0]!.id;

          const usageSaved = await putPropertyUsage(tx, waveCFlatId, {
            revision: "1",
            profile: {
              areaMilliM2: "50000",
              purchaseFeesMinor: "0",
            },
            usagePeriods: [
              {
                kind: "rent",
                fromDay: "2025-01-01",
                toDay: null,
              },
            ],
            ownershipPeriods: [
              {
                fromDay: "2025-01-01",
                toDay: null,
                shareN: "1",
                shareD: "1",
              },
            ],
          });
          const rentedUsageId = usageSaved.response.usagePeriods[0]!.id;

          const maintTxId = await post(
            tx,
            sharedAccId,
            {
              sourceId: "wave-c-flat-maint-1",
              booked: "2025-07-01",
              occurred: "2025-07-01",
              amount: { minor: -5_000n, currency: "PLN" },
              payee: "Wspolnota",
              title: "Maintenance repair",
            },
            identityQuote,
          );
          await linkAssetParts(
            tx,
            maintTxId,
            [
              {
                assetId: waveCFlatId,
                transactionId: maintTxId,
                splitId: null,
                minor: 5_000n,
                kind: "maintenance",
              },
            ],
            1n,
          );

          const capexTxId = await post(
            tx,
            sharedAccId,
            {
              sourceId: "wave-c-flat-capex-1",
              booked: "2025-08-01",
              occurred: "2025-08-01",
              amount: { minor: -100_000n, currency: "PLN" },
              payee: "General Renovation",
              title: "Bathroom CAPEX",
            },
            identityQuote,
          );
          await linkAssetParts(
            tx,
            capexTxId,
            [
              {
                assetId: waveCFlatId,
                transactionId: capexTxId,
                splitId: null,
                minor: 100_000n,
                kind: "capex",
              },
            ],
            1n,
          );

          // Verify CAPEX excluded from operating total & perM2
          const propCosts = await getPropertyCosts(tx, waveCFlatId, {
            from: "2025-01-01",
            to: "2026-01-01",
          });
          assert.equal(propCosts.value!.operating, 5_000n);
          assert.equal(propCosts.value!.capex, 100_000n);
          assert.deepEqual(propCosts.value!.perM2, { n: 100n, d: 1n });

          // 3) Rental Ledger (rent_dues, rent_receipts) + Deposit (liability, neutral to Net Worth)
          const dueRes = await createRentDue(tx, waveCFlatId, {
            usageId: rentedUsageId,
            dueOn: "2026-01-10",
            minor: "250000",
            currency: "PLN",
            notes: "January 2026 Rent",
          });
          const rentInflowTxId = await post(
            tx,
            sharedAccId,
            {
              sourceId: "wave-c-rent-in-1",
              booked: "2026-01-10",
              occurred: "2026-01-10",
              amount: { minor: 250_000n, currency: "PLN" },
              payee: "Tenant Jan",
              title: "Rent Jan 2026",
            },
            identityQuote,
          );
          await createRentReceipt(tx, waveCFlatId, {
            dueId: dueRes.response.due.id,
            transactionId: rentInflowTxId,
            minor: "250000",
            classification: "rent",
            confirmed: true,
          });

          const depositTxId = await post(
            tx,
            sharedAccId,
            {
              sourceId: "wave-c-deposit-in-1",
              booked: "2026-01-05",
              occurred: "2026-01-05",
              amount: { minor: 300_000n, currency: "PLN" },
              payee: "Tenant Jan",
              title: "Security deposit",
            },
            identityQuote,
          );
          await createRentalDeposit(tx, ownerCtx, waveCFlatId, {
            transactionId: depositTxId,
            day: "2026-01-05",
            kind: "received",
            minor: "300000",
            currency: "PLN",
            notes: "Initial deposit",
          });

          const depositRefundTxId = await post(
            tx,
            sharedAccId,
            {
              sourceId: "wave-c-deposit-refund-1",
              booked: "2026-01-12",
              occurred: "2026-01-12",
              amount: { minor: -100_000n, currency: "PLN" },
              payee: "Tenant Jan",
              title: "Partial deposit refund",
            },
            identityQuote,
          );
          await createRentalDeposit(tx, ownerCtx, waveCFlatId, {
            transactionId: depositRefundTxId,
            day: "2026-01-12",
            kind: "refunded",
            minor: "100000",
            currency: "PLN",
            notes: "Partial deposit refund",
          });

          // 4) Polish Rental Tax (strictly private, 2026 standard 8.5% & 2027 15% related-party!)
          //    Note: Wave C Flat is in shared household scope, so taxpayer confirms their own 2026 share via rental_tax_inputs!
          await upsertRentalTaxYear(
            tx,
            ownerCtx,
            2026,
            {
              expectedRevision: "0",
              maritalElection: false,
              maritalCommunityConfirmed: false,
              statementFiledConfirmed: false,
              inputs: [
                {
                  propertyRef: waveCFlatId,
                  day: "2026-01-10",
                  eligibleMinor: "250000",
                  related: false,
                  confirmed: true,
                },
              ],
              classifications: [
                {
                  propertyRef: waveCFlatId,
                  related: false,
                  confirmed: true,
                },
              ],
            },
            () => "2026-12-31T12:00:00.000Z",
          );
          await upsertRentalTaxYear(
            tx,
            ownerCtx,
            2027,
            {
              expectedRevision: "0",
              maritalElection: false,
              maritalCommunityConfirmed: false,
              statementFiledConfirmed: false,
              inputs: [
                {
                  propertyRef: "related-unit-2027",
                  day: "2027-03-15",
                  eligibleMinor: "12000000",
                  related: true,
                  confirmed: true,
                },
              ],
            },
            () => "2027-12-31T12:00:00.000Z",
          );

          const tax2026 = await getRentalTaxYearPayload(
            tx,
            ownerCtx,
            2026,
            {},
            () => "2026-12-31T12:00:00.000Z",
          );
          assert.equal(tax2026.report.value!.tax, "21250"); // 8.5% of 250000

          const tax2027 = await getRentalTaxYearPayload(
            tx,
            ownerCtx,
            2027,
            {},
            () => "2027-12-31T12:00:00.000Z",
          );
          // Dz.U. 2026 poz. 1585: 8.5% up to 100,000 PLN (10,000,000 minor) + 15% on 20,000 PLN related-party excess = 1,150,000 minor
          assert.equal(tax2027.report.value!.tax, "1150000");

          // Rental Performance: 'all' includes private tax; 'ours' hides private tax!
          const perfAll = await getRentalPerformance(
            tx,
            ownerCtx,
            waveCFlatId,
            { from: "2026-01-01", to: "2026-12-31" },
            { view: "all", now: () => "2026-12-31T12:00:00.000Z" },
          );
          assert.equal(perfAll.value!.noi, 250_000n);
          const perfOurs = await getRentalPerformance(
            tx,
            ownerCtx,
            waveCFlatId,
            { from: "2026-01-01", to: "2026-12-31" },
            { view: "ours", now: () => "2026-12-31T12:00:00.000Z" },
          );
          assert.equal(perfOurs.value!.cf, null);

          // 5) Personal Inflation Level 1 (no consent needed) + Level 2 (403 without consent -> grant -> shrinkflation [125n,-125n])
          const l1BeforeConsent = await getPersonalInflation(
            tx,
            "mine",
            { from: "2025-01-01", to: "2025-02-01" },
            { from: "2026-01-01", to: "2026-02-01" },
            1,
          );
          assert.equal(l1BeforeConsent.version, "personal_inflation.laspeyres.l1.v1");

          await assert.rejects(
            () =>
              getPersonalInflation(
                tx,
                "mine",
                { from: "2025-01-01", to: "2025-02-01" },
                { from: "2026-01-01", to: "2026-02-01" },
                2,
              ),
            (err: unknown) => err instanceof ForbiddenError,
          );

          // Create two real encrypted PDF receipts (base 500g / 500n -> current 400g / 500n) + fuel receipt linked to Level 1 tx
          const baseTxId = await post(
            tx,
            ownerPrivAccId,
            {
              sourceId: "wave-c-butter-base",
              booked: "2025-01-10",
              occurred: "2025-01-10",
              amount: { minor: -500n, currency: "PLN" },
              payee: "Shop Base",
              title: "Butter 500g",
            },
            identityQuote,
          );
          const baseDocId = await putDocument(
            tx,
            ownerPrivateScope,
            Readable.from(createWaveSamplePdf("WAVE-C-BASE")),
            {
              storage: waveCDocStorage,
              keyring: waveCKeyring,
              docType: "receipt",
              declaredFilename: "base.pdf",
              declaredMime: "application/pdf",
              capturedOn: "2025-01-10",
              currency: "PLN",
              totalMinor: 500n,
              vendorName: "Shop Base",
              uploadedByUserId: ownerUserId,
            },
          );
          await replaceDocumentLinks(tx, ownerCtx, baseDocId, [
            { transactionId: baseTxId, allocatedMinor: 500n },
          ]);
          const baseSavedItems = await saveReceiptItems(tx, ownerCtx, baseDocId, [
            {
              label: "Butter 82% 500g",
              quantityMilli: 1000,
              grossMinor: 600n,
              discountMinor: 100n,
            },
          ]);

          const curTxId = await post(
            tx,
            ownerPrivAccId,
            {
              sourceId: "wave-c-butter-cur",
              booked: "2026-01-10",
              occurred: "2026-01-10",
              amount: { minor: -500n, currency: "PLN" },
              payee: "Shop Cur",
              title: "Butter 400g",
            },
            identityQuote,
          );
          const curDocId = await putDocument(
            tx,
            ownerPrivateScope,
            Readable.from(createWaveSamplePdf("WAVE-C-CUR")),
            {
              storage: waveCDocStorage,
              keyring: waveCKeyring,
              docType: "invoice",
              declaredFilename: "cur.pdf",
              declaredMime: "application/pdf",
              capturedOn: "2026-01-10",
              currency: "PLN",
              totalMinor: 500n,
              vendorName: "Shop Cur",
              uploadedByUserId: ownerUserId,
            },
          );
          await replaceDocumentLinks(tx, ownerCtx, curDocId, [
            { transactionId: curTxId, allocatedMinor: 500n },
          ]);
          const curSavedItems = await saveReceiptItems(tx, ownerCtx, curDocId, [
            {
              label: "Butter 82% 400g",
              quantityMilli: 1000,
              grossMinor: 500n,
              discountMinor: 0n,
            },
          ]);

          // Seed a matching 2026-05-10 fuel fill so May 2025 vs May 2026 has an ACCEPTED Level 1 energy pair,
          // then attach a receipt to the Level-1 fuelTxId to verify accepted-coverage already_in_level_1 exclusion.
          const fuelCurTxId = await post(
            tx,
            ownerPrivAccId,
            {
              sourceId: "wave-c-fuel-cur-2026",
              booked: "2026-05-10",
              occurred: "2026-05-10",
              amount: { minor: -31_000n, currency: "PLN" },
              payee: "Orlen Wave C",
              title: "Fuel 50L May 2026",
            },
            identityQuote,
          );
          await linkAssetParts(
            tx,
            fuelCurTxId,
            [
              {
                assetId: waveCCarId,
                transactionId: fuelCurTxId,
                splitId: null,
                minor: 31_000n,
                kind: "fuel",
              },
            ],
            1n,
          );
          await createVehicleEnergy(tx, waveCCarId, {
            day: "2026-05-10",
            odometerKm: "12000",
            carrier: "fuel",
            quantityAtoms: "50000",
            quantityScale: 3,
            fullFill: true,
            meterReset: false,
            transactionId: fuelCurTxId,
            splitId: null,
            costMinor: "31000",
            currency: "PLN",
          });

          const fuelDocId = await putDocument(
            tx,
            ownerPrivateScope,
            Readable.from(createWaveSamplePdf("WAVE-C-FUEL")),
            {
              storage: waveCDocStorage,
              keyring: waveCKeyring,
              docType: "receipt",
              declaredFilename: "fuel.pdf",
              declaredMime: "application/pdf",
              capturedOn: "2025-05-10",
              currency: "PLN",
              totalMinor: 30_000n,
              vendorName: "Orlen Wave C",
              uploadedByUserId: ownerUserId,
            },
          );
          await replaceDocumentLinks(tx, ownerCtx, fuelDocId, [
            { transactionId: fuelTxId, allocatedMinor: 30_000n },
          ]);
          const fuelSavedItems = await saveReceiptItems(tx, ownerCtx, fuelDocId, [
            {
              label: "PB95 50L",
              quantityMilli: 50000,
              grossMinor: 30_000n,
              discountMinor: 0n,
            },
          ]);

          await putPersonalInflationBasket(tx, ownerCtx, {
            expectedRevision: "0",
            consentGranted: true,
            sharedSummaryOptIn: false,
            items: [
              {
                receiptItemId: baseSavedItems[0]!.id,
                productKey: waveCPrivateSku,
                packAtoms: "500",
                packScale: 0,
                unit: "g",
                confirmed: true,
              },
              {
                receiptItemId: curSavedItems[0]!.id,
                productKey: waveCPrivateSku,
                packAtoms: "400",
                packScale: 0,
                unit: "g",
                confirmed: true,
              },
              {
                receiptItemId: fuelSavedItems[0]!.id,
                productKey: "pb95-wave-c",
                packAtoms: "1",
                packScale: 0,
                unit: "l",
                confirmed: true,
              },
            ],
          });

          const l2Mine = await getPersonalInflationResponse(tx, {
            view: "mine",
            level: "2",
            baseFrom: "2025-01-01",
            baseTo: "2025-02-01",
            currentFrom: "2026-01-01",
            currentTo: "2026-02-01",
            includeTotalChange: "false",
          });
          assert.deepEqual(l2Mine.report.value?.rate, { n: "1", d: "4" });
          assert.equal(l2Mine.report.value?.priceDelta, "125");
          assert.equal(l2Mine.report.value?.quantityDelta, "-125");

          // Verify Level 1 dedup on period covering 2025-05-10
          const l2May = await getPersonalInflationResponse(tx, {
            view: "mine",
            level: "2",
            baseFrom: "2025-05-01",
            baseTo: "2025-06-01",
            currentFrom: "2026-05-01",
            currentTo: "2026-06-01",
            includeTotalChange: "false",
          });
          assert.equal(
            l2May.exclusions.some((e) => e.reason === "already_in_level_1"),
            true,
          );

          // Shared view ('ours') NEVER leaks private SKU or private basket metadata
          const l2Ours = await getPersonalInflationResponse(tx, {
            view: "ours",
            level: "2",
            baseFrom: "2025-01-01",
            baseTo: "2025-02-01",
            currentFrom: "2026-01-01",
            currentTo: "2026-02-01",
          });
          assert.equal(l2Ours.basket, null);
          assert.equal(
            JSON.stringify(l2Ours).includes(waveCPrivateSku),
            false,
          );
          assert.equal(
            l2Ours.report.missing.includes(
              "private_basket_hidden_in_shared_view",
            ),
            true,
          );

          // Exercise dedicated Level 2 consent revocation path, verify 403, then re-grant before snapshot
          const revoked = await revokePersonalInflationConsent(tx, ownerCtx);
          assert.equal(revoked.consentGranted, false);
          await assert.rejects(
            () =>
              getPersonalInflation(
                tx,
                "mine",
                { from: "2025-01-01", to: "2025-02-01" },
                { from: "2026-01-01", to: "2026-02-01" },
                2,
              ),
            (err: unknown) => err instanceof ForbiddenError,
          );
          await putPersonalInflationBasket(tx, ownerCtx, {
            expectedRevision: revoked.revision,
            consentGranted: true,
            sharedSummaryOptIn: false,
          });
        },
        { pool: appPool },
      );

      // Verify Net Worth invariance across BOTH deposit receipt (2026-01-05) AND deposit refund (2026-01-12)
      const depRunId = await backfill(
        ownerCtx,
        sharedScope,
        "2026-01-04",
        "2026-01-13",
        {
          pool: appPool,
          workerPool,
          baseCurrency: "PLN",
        },
      );
      await publish(depRunId, { ctx: ownerCtx, pool: appPool });
      const depWealth = await adminPool.query<{
        day: string;
        payables_minor: string;
        total_minor: string;
      }>(
        `SELECT to_char(wd.day, 'YYYY-MM-DD') AS day,
                wd.payables_minor::text AS payables_minor,
                wd.total_minor::text AS total_minor
         FROM public.wealth_days AS wd
         JOIN public.valuation_runs AS vr
           ON vr.workspace_id = wd.workspace_id
          AND vr.scope_id = wd.scope_id
          AND vr.id = wd.run_id
         WHERE wd.workspace_id = $1::uuid
           AND wd.scope_id = $2::uuid
           AND vr.is_active = true
           AND wd.day IN ('2026-01-04', '2026-01-05', '2026-01-11', '2026-01-12')
         ORDER BY wd.day ASC`,
        [workspaceId, sharedScope.scope_id],
      );
      const wealthByDay = new Map(depWealth.rows.map((r) => [r.day, r]));
      assert.equal(wealthByDay.get("2026-01-04")?.payables_minor, "0");
      assert.equal(wealthByDay.get("2026-01-05")?.payables_minor, "300000");
      assert.equal(
        wealthByDay.get("2026-01-05")?.total_minor,
        wealthByDay.get("2026-01-04")?.total_minor,
        "Receiving refundable deposit MUST leave Net Worth unchanged",
      );
      assert.equal(wealthByDay.get("2026-01-11")?.payables_minor, "300000");
      assert.equal(wealthByDay.get("2026-01-12")?.payables_minor, "200000");
      assert.equal(
        wealthByDay.get("2026-01-12")?.total_minor,
        wealthByDay.get("2026-01-11")?.total_minor,
        "Refunding refundable deposit MUST leave Net Worth unchanged",
      );
    }

    // 5. View isolation ('mine', 'ours', 'all') + getDataHealth(tx, view, period)
    const healthPeriod: Period = { from: "2025-01-01", to: "2025-04-01" };
    const views: readonly View[] = ["mine", "ours", "all"];

    await withScope(
      ownerCtx,
      async (tx) => {
        for (const view of views) {
          const report = await getDataHealth(tx, view, healthPeriod);
          assert.equal(report.view, view);
          assert.equal(report.currency, "PLN");
          assert.ok(Array.isArray(report.value));
          assert.ok(Array.isArray(report.sources) && report.sources.length > 0);
          assert.ok(Array.isArray(report.assumptions) && report.assumptions.length > 0);

          const accountIdsInCoverage = new Set(
            report.accountCoverage.map((c) => c.accountId),
          );
          const issueResourceIds = new Set(
            (report.value ?? []).map((issue) => issue.resourceId),
          );

          // Owner MUST NEVER see Partner's private account in ANY view
          assert.equal(
            accountIdsInCoverage.has(partnerPrivAccId),
            false,
            `Partner private account leaked into owner view=${view}`,
          );
          assert.equal(
            issueResourceIds.has(partnerPrivAccId),
            false,
            `Partner private issue leaked into owner view=${view}`,
          );

          if (view === "ours") {
            // Shared view ('ours') MUST NEVER expose Owner's private accounts or private issues
            assert.equal(accountIdsInCoverage.has(ownerPrivAccId), false);
            assert.equal(issueResourceIds.has(ownerPrivAccId), false);
            assert.equal(accountIdsInCoverage.has(sharedAccId), true);
            assert.ok(
              (report.value ?? []).some((i) => i.code === "STATEMENT_GAP"),
              "Expected shared STATEMENT_GAP issue in view=ours",
            );
          } else if (view === "mine") {
            assert.equal(accountIdsInCoverage.has(ownerPrivAccId), true);
            assert.equal(accountIdsInCoverage.has(sharedAccId), false);
            assert.ok(
              (report.value ?? []).some(
                (i) => i.code === "OPENING_BALANCE_UNKNOWN" && i.resourceId === ownerPrivAccId,
              ),
              "Expected owner private OPENING_BALANCE_UNKNOWN issue in view=mine",
            );
          } else {
            assert.equal(accountIdsInCoverage.has(ownerPrivAccId), true);
            assert.equal(accountIdsInCoverage.has(sharedAccId), true);
          }
        }

        // Verify shared view ('ours') scope filter NEVER exposes Owner's private OKI portfolio or private OKI-IN statements
        const oursScopeIds = await visibleScopes(tx, "ours");
        const oursOkiAccs = await tx.client.query<{ id: Id }>(
          `SELECT id FROM public.oki_accounts WHERE scope_id = ANY($1::uuid[])`,
          [oursScopeIds],
        );
        assert.equal(oursOkiAccs.rows.length, 0);
        const oursOkiStmts = await tx.client.query<{ id: Id }>(
          `SELECT id FROM public.oki_statements WHERE scope_id = ANY($1::uuid[])`,
          [oursScopeIds],
        );
        assert.equal(oursOkiStmts.rows.length, 0);

        const okiOwner = await getOkiSummary(tx, ownerCtx, 2027, {
          asOf: "2027-12-31",
        });
        assert.deepEqual(okiOwner.value!.annual, {
          usedSavings: 2_500_000n,
          usedInvestment: 7_500_000n,
          base: 200_000n,
          tax: 1_700n,
        });

        // Verify raw SQL under FORCE RLS never exposes Partner's private account or transactions to Owner
        const ownerVisibleAccs = await tx.client.query<{ id: Id }>(
          `SELECT id FROM public.accounts WHERE workspace_id = app_rls.ctx_workspace_id()`,
        );
        const ownerAccIdSet = new Set(ownerVisibleAccs.rows.map((r) => r.id));
        assert.equal(ownerAccIdSet.has(partnerPrivAccId), false);
        assert.equal(ownerAccIdSet.has(ownerPrivAccId), true);
        assert.equal(ownerAccIdSet.has(sharedAccId), true);

        if (hasWaveB) {
          const mineScopes = await visibleScopes(tx, "mine");
          const allScopes = await visibleScopes(tx, "all");

          // Shared view ('ours') hides private Inbox, private Project, private IOU, and private Contract/Reminders
          const oursInbox = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.inbox_events WHERE scope_id = ANY($1::uuid[])`,
            [oursScopeIds],
          );
          assert.equal(oursInbox.rows.length, 0);

          const oursProjects = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.projects WHERE scope_id = ANY($1::uuid[])`,
            [oursScopeIds],
          );
          assert.deepEqual(
            oursProjects.rows.map((r) => r.id),
            [waveBSharedProjectId],
          );

          const mineProjects = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.projects WHERE scope_id = ANY($1::uuid[])`,
            [mineScopes],
          );
          assert.deepEqual(
            mineProjects.rows.map((r) => r.id),
            [waveBPrivateProjectId],
          );

          const oursLoans = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.personal_loans WHERE scope_id = ANY($1::uuid[])`,
            [oursScopeIds],
          );
          assert.equal(oursLoans.rows.length, 0);

          const oursContracts = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.contracts WHERE scope_id = ANY($1::uuid[])`,
            [oursScopeIds],
          );
          assert.deepEqual(
            oursContracts.rows.map((r) => r.id),
            [waveBSharedContractId],
          );

          const mineContracts = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.contracts WHERE scope_id = ANY($1::uuid[])`,
            [mineScopes],
          );
          assert.deepEqual(
            mineContracts.rows.map((r) => r.id),
            [waveBPrivateContractId],
          );

          // Owner in 'all' view MUST NEVER see Partner's private contract
          const ownerAllContracts = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.contracts WHERE scope_id = ANY($1::uuid[])`,
            [allScopes],
          );
          const ownerContractIds = new Set(ownerAllContracts.rows.map((r) => r.id));
          assert.equal(ownerContractIds.has(partnerPrivateContractId!), false);
          assert.equal(ownerContractIds.has(waveBPrivateContractId!), true);
          assert.equal(ownerContractIds.has(waveBSharedContractId!), true);
        }
      },
      { pool: appPool },
    );

    // Partner MUST NEVER see Owner's private accounts, private Data Health issues, private OKI, or private Wave B records
    await withScope(
      partnerCtx,
      async (tx) => {
        const partnerHealthAll = await getDataHealth(tx, "all", healthPeriod);
        const partnerCovIds = new Set(
          partnerHealthAll.accountCoverage.map((c) => c.accountId),
        );
        assert.equal(partnerCovIds.has(ownerPrivAccId), false);
        assert.equal(partnerCovIds.has(partnerPrivAccId), true);
        assert.equal(partnerCovIds.has(sharedAccId), true);

        const partnerOki = await getOkiSummary(tx, partnerCtx, 2027, {
          asOf: "2027-12-31",
        });
        assert.equal(partnerOki.value!.annual.tax, 0n);
        assert.equal(partnerOki.value!.annual.base, 0n);

        if (hasWaveB) {
          const pInbox = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.inbox_events`,
          );
          assert.equal(pInbox.rows.length, 0);

          const pProjects = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.projects`,
          );
          assert.equal(
            pProjects.rows.some((r) => r.id === waveBPrivateProjectId),
            false,
          );
          assert.equal(
            pProjects.rows.some((r) => r.id === waveBSharedProjectId),
            true,
          );

          const pLoans = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.personal_loans`,
          );
          assert.equal(pLoans.rows.length, 0);

          const pContracts = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.contracts`,
          );
          const pContractIds = new Set(pContracts.rows.map((r) => r.id));
          assert.equal(pContractIds.has(waveBPrivateContractId!), false);
          assert.equal(pContractIds.has(waveBSharedContractId!), true);
          assert.equal(pContractIds.has(partnerPrivateContractId!), true);
        }

        if (hasWaveC) {
          // Partner MUST NEVER see Owner's private rental tax profiles/inputs or inflation basket/items
          const pTaxProfs = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.rental_tax_profiles`,
          );
          assert.equal(pTaxProfs.rows.length, 0);
          const pTaxInputs = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.rental_tax_inputs`,
          );
          assert.equal(pTaxInputs.rows.length, 0);
          const pBaskets = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.inflation_baskets`,
          );
          assert.equal(pBaskets.rows.length, 0);
          const pBasketItems = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.basket_items`,
          );
          assert.equal(pBasketItems.rows.length, 0);
        }

        if (hasWaveE && waveCKeyring) {
          // Seed Partner's own private Emergency Vault item while Partner is active
          await saveVaultItem(
            tx,
            partnerPrivateScope,
            {
              section: "banks",
              label: "Wave E Partner Private Record",
              contact: "Partner Notary",
              instruction: "WAVE_E_PARTNER_EMERGENCY_INSTRUCTION_912",
              last4: "4321",
              location: null,
              publicAddress: null,
            },
            { keyring: waveCKeyring },
          );
        }
      },
      { pool: appPool },
    );

    // 6. Active membership epoch check: stage backfill for Partner, revoke Partner (bumps epoch),
    //    then confirm BOTH stale-epoch withScope AND stale backfill publish fail closed!
    const partnerPreEpochRes = await adminPool.query<{ epoch: string }>(
      `SELECT epoch::text AS epoch
       FROM public.memberships
       WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
      [workspaceId, partnerUserId],
    );
    const partnerStaleEpoch = BigInt(partnerPreEpochRes.rows[0]!.epoch);

    const stagedRunId = await backfill(
      partnerCtx,
      partnerPrivateScope,
      "2025-02-10",
      "2025-02-12",
      { pool: appPool },
    );

    // Revoke Partner membership -> increments epoch & revokes access
    await changeRole(ownerCtx, partnerUserId, null, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const partnerPostEpochRes = await adminPool.query<{
      status: string;
      epoch: string;
    }>(
      `SELECT status, epoch::text AS epoch
       FROM public.memberships
       WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
      [workspaceId, partnerUserId],
    );
    assert.equal(partnerPostEpochRes.rows[0]!.status, "revoked");
    assert.ok(
      BigInt(partnerPostEpochRes.rows[0]!.epoch) > partnerStaleEpoch,
      "Expected membership epoch to increment upon revocation",
    );

    // Stale-epoch withScope MUST fail with ForbiddenError
    await assert.rejects(
      () =>
        withScope(
          partnerCtx,
          async (tx) => {
            await tx.client.query("SELECT 1");
          },
          { pool: appPool, expectedEpoch: partnerStaleEpoch },
        ),
      (err: unknown) => err instanceof ForbiddenError,
    );

    // Stale backfill publish MUST fail closed and NOT activate the valuation run
    await assert.rejects(
      () => publish(stagedRunId, { ctx: partnerCtx, pool: appPool }),
      (err: unknown) => err instanceof ForbiddenError,
    );
    const runStateAfterRevoke = await adminPool.query<{
      state: string;
      is_active: boolean;
    }>(
      `SELECT state, is_active FROM public.valuation_runs WHERE id = $1::uuid`,
      [stagedRunId],
    );
    assert.equal(runStateAfterRevoke.rows[0]!.is_active, false);

    // For Wave B: revoked Partner's pre-enqueued contracts.remind job MUST be cancelled & publish 0 alerts!
    if (hasWaveB && partnerRemindJobId && partnerPrivateContractId) {
      const revokedRemindRes = await runJobWithResult(partnerRemindJobId, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      assert.equal(revokedRemindRes.outcome, "cancelled");
      const partnerAlerts = await adminPool.query<{ id: Id }>(
        `SELECT id FROM public.contract_reminders
         WHERE contract_id = $1::uuid AND status = 'sent'`,
        [partnerPrivateContractId],
      );
      assert.equal(partnerAlerts.rows.length, 0);
    }

    // 7. Full double export -> restore -> re-export -> re-restore round-trip parity
    const snapshotState = async (ctx: Ctx) =>
      withScope(
        ctx,
        async (tx) => {
          const balRes = await tx.client.query<{
            name: string;
            currency: string;
            opening_state: string;
            balance_minor: string | null;
          }>(
            `SELECT
               a.name,
               a.currency,
               a.opening_state,
               CASE
                 WHEN a.opening_state = 'unknown' THEN NULL
                 ELSE (a.opening_balance_minor + COALESCE(SUM(t.amount_minor) FILTER (WHERE t.status = 'posted'), 0))::text
               END AS balance_minor
             FROM public.accounts AS a
             LEFT JOIN public.transactions AS t
               ON t.workspace_id = a.workspace_id
              AND t.scope_id = a.scope_id
              AND t.account_id = a.id
             WHERE a.workspace_id = app_rls.ctx_workspace_id()
             GROUP BY a.id, a.name, a.currency, a.opening_state, a.opening_balance_minor
             ORDER BY a.name ASC`,
          );

          const catRes = await tx.client.query<{
            category_name: string;
            tx_count: number;
            sum_minor: string;
          }>(
            `SELECT
               COALESCE(c.name, '__uncategorized__') AS category_name,
               COUNT(*)::int AS tx_count,
               SUM(t.amount_minor)::text AS sum_minor
             FROM public.transactions AS t
             LEFT JOIN public.categories AS c
               ON c.workspace_id = t.workspace_id
              AND c.scope_id = t.scope_id
              AND c.id = t.category_id
             WHERE t.workspace_id = app_rls.ctx_workspace_id()
               AND t.status = 'posted'
             GROUP BY COALESCE(c.name, '__uncategorized__')
             ORDER BY category_name ASC`,
          );

          const okiReport = await getOkiSummary(tx, ctx, 2027, {
            asOf: "2027-12-31",
          });

          if (!hasWaveB) {
            return {
              balances: balRes.rows,
              categories: catRes.rows,
              okiAnnual: okiReport.value!.annual,
              waveB: null,
            };
          }

          const inboxEventsRes = await tx.client.query<{
            source: string;
            state: string;
            amount_minor: string;
            currency: string;
            merchant: string | null;
          }>(
            `SELECT source, state, amount_minor::text AS amount_minor, currency, merchant
             FROM public.inbox_events
             WHERE workspace_id = app_rls.ctx_workspace_id()
             ORDER BY occurred_at ASC, merchant ASC`,
          );

          const inboxBookingsRes = await tx.client.query<{
            merchant: string | null;
            tx_amount_minor: string;
            tx_currency: string;
          }>(
            `SELECT e.merchant, t.amount_minor::text AS tx_amount_minor, t.currency AS tx_currency
             FROM public.inbox_bookings AS b
             JOIN public.inbox_events AS e
               ON e.workspace_id = b.workspace_id AND e.scope_id = b.scope_id AND e.id = b.event_id
             JOIN public.transactions AS t
               ON t.workspace_id = b.workspace_id AND t.scope_id = b.scope_id AND t.id = b.transaction_id
             WHERE b.workspace_id = app_rls.ctx_workspace_id()
             ORDER BY e.merchant ASC`,
          );

          const projectsRes = await tx.client.query<{
            id: Id;
            name: string;
            visibility: string;
            currency: string;
            budget_minor: string;
          }>(
            `SELECT id, name, visibility, currency, budget_minor::text AS budget_minor
             FROM public.projects
             WHERE workspace_id = app_rls.ctx_workspace_id()
             ORDER BY name ASC`,
          );
          const projectStatuses = [];
          for (const proj of projectsRes.rows) {
            const st = await getProjectStatus(tx, proj.id, "2025-03-20");
            projectStatuses.push({
              name: proj.name,
              visibility: proj.visibility,
              currency: proj.currency,
              budget_minor: proj.budget_minor,
              spent: st.value!.spent.toString(10),
              planned: st.value!.planned.toString(10),
              remaining: st.value!.remaining.toString(10),
            });
          }

          const loansRes = await tx.client.query<{
            alias: string;
            kind: string;
            currency: string;
            principal_minor: string;
            own_minor: string;
            settled_minor: string;
          }>(
            `SELECT
               p.alias,
               l.kind,
               l.currency,
               l.principal_minor::text AS principal_minor,
               l.own_minor::text AS own_minor,
               COALESCE(SUM(s.amount_minor), 0)::text AS settled_minor
             FROM public.personal_loans AS l
             JOIN public.local_parties AS p
               ON p.workspace_id = l.workspace_id AND p.scope_id = l.scope_id AND p.id = l.party_id
             LEFT JOIN public.personal_settlements AS s
               ON s.workspace_id = l.workspace_id AND s.scope_id = l.scope_id AND s.claim_id = l.id
             WHERE l.workspace_id = app_rls.ctx_workspace_id()
             GROUP BY p.alias, l.id, l.kind, l.currency, l.principal_minor, l.own_minor
             ORDER BY p.alias ASC, l.kind ASC`,
          );

          const contractsRes = await tx.client.query<{
            name: string;
            visibility: string;
            kind: string;
            starts_on: string;
            ends_on: string | null;
            notice_opens: string | null;
            notice_override: string | null;
            reminder_open_offsets: number[];
            reminder_last_offsets: number[];
          }>(
            `SELECT
               name,
               visibility,
               kind,
               starts_on::text AS starts_on,
               ends_on::text AS ends_on,
               notice_opens::text AS notice_opens,
               notice_override::text AS notice_override,
               reminder_open_offsets,
               reminder_last_offsets
             FROM public.contracts
             WHERE workspace_id = app_rls.ctx_workspace_id()
             ORDER BY name ASC`,
          );

          const contractPaymentsRes = await tx.client.query<{
            contract_name: string;
            label: string;
            amount_minor: string;
            currency: string;
            cadence: string;
            next_due_on: string;
            obligation_ends_on: string | null;
          }>(
            `SELECT
               c.name AS contract_name,
               cp.label,
               cp.amount_minor::text AS amount_minor,
               cp.currency,
               cp.cadence,
               cp.next_due_on::text AS next_due_on,
               cp.obligation_ends_on::text AS obligation_ends_on
             FROM public.contract_payments AS cp
             JOIN public.contracts AS c
               ON c.workspace_id = cp.workspace_id AND c.scope_id = cp.scope_id AND c.id = cp.contract_id
             WHERE cp.workspace_id = app_rls.ctx_workspace_id()
             ORDER BY c.name ASC, cp.label ASC`,
          );

          const contractRemindersRes = await tx.client.query<{
            contract_name: string;
            kind: string;
            offset_days: number;
            remind_on: string;
            status: string;
          }>(
            `SELECT
               c.name AS contract_name,
               cr.kind,
               cr.offset_days,
               cr.remind_on::text AS remind_on,
               cr.status
             FROM public.contract_reminders AS cr
             JOIN public.contracts AS c
               ON c.workspace_id = cr.workspace_id AND c.scope_id = cr.scope_id AND c.id = cr.contract_id
             WHERE cr.workspace_id = app_rls.ctx_workspace_id()
             ORDER BY c.name ASC, cr.remind_on ASC, cr.status ASC`,
          );

          let waveCSnap: unknown = null;
          if (hasWaveC) {
            const propsRes = await tx.client.query<{ id: Id; name: string }>(
              `SELECT id, name
               FROM public.properties
               WHERE workspace_id = app_rls.ctx_workspace_id()
                 AND name IN ('Wave C Car', 'Wave C Flat')
               ORDER BY name ASC`,
            );
            const carRow = propsRes.rows.find((p) => p.name === "Wave C Car");
            const flatRow = propsRes.rows.find((p) => p.name === "Wave C Flat");
            assert.ok(carRow && flatRow, "Expected Wave C Car and Wave C Flat");

            const tcoRep = await getAssetTco(tx, carRow.id, {
              from: "2025-01-01",
              to: "2026-01-01",
            });
            const propCostRep = await getPropertyCosts(tx, flatRow.id, {
              from: "2025-01-01",
              to: "2026-01-01",
            });
            const rentalPerfAll = await getRentalPerformance(
              tx,
              ctx,
              flatRow.id,
              { from: "2026-01-01", to: "2026-12-31" },
              { view: "all", now: () => "2026-12-31T12:00:00.000Z" },
            );
            const tax26 = await getRentalTaxYearPayload(
              tx,
              ctx,
              2026,
              {},
              () => "2026-12-31T12:00:00.000Z",
            );
            const tax27 = await getRentalTaxYearPayload(
              tx,
              ctx,
              2027,
              {},
              () => "2027-12-31T12:00:00.000Z",
            );
            const inflL1 = await getPersonalInflation(
              tx,
              "mine",
              { from: "2025-01-01", to: "2025-02-01" },
              { from: "2026-01-01", to: "2026-02-01" },
              1,
            );
            const inflL2 = await getPersonalInflation(
              tx,
              "mine",
              { from: "2025-01-01", to: "2025-02-01" },
              { from: "2026-01-01", to: "2026-02-01" },
              2,
            );
            const taxClassSnap = await tx.client.query<{
              year: number;
              related: boolean;
              confirmed: boolean;
            }>(
              `SELECT year, related, confirmed
               FROM public.rental_tax_classifications
               WHERE workspace_id = app_rls.ctx_workspace_id()
               ORDER BY year ASC, related ASC, confirmed ASC`,
            );
            const basketItemsSnap = await tx.client.query<{
              product_key: string;
              pack_atoms: string;
              pack_scale: number;
              unit: string;
              confirmed: boolean;
            }>(
              `SELECT product_key, pack_atoms::text AS pack_atoms, pack_scale, unit, confirmed
               FROM public.basket_items
               WHERE workspace_id = app_rls.ctx_workspace_id()
               ORDER BY product_key ASC, pack_atoms ASC`,
            );
            waveCSnap = {
              tcoCash: tcoRep.value!.cash.toString(10),
              tcoOperating: tcoRep.value!.operating.toString(10),
              tcoFinancing: tcoRep.value!.financing.toString(10),
              propOperating: propCostRep.value!.operating.toString(10),
              propCapex: propCostRep.value!.capex.toString(10),
              propPerM2: propCostRep.value!.perM2
                ? `${propCostRep.value!.perM2.n}/${propCostRep.value!.perM2.d}`
                : null,
              rentalNoi: rentalPerfAll.value!.noi.toString(10),
              rentalCf: rentalPerfAll.value!.cf?.toString(10) ?? null,
              tax2026: tax26.report.value!.tax,
              tax2027: tax27.report.value!.tax,
              taxClassifications: taxClassSnap.rows,
              inflL1Matched: inflL1.value!.matched,
              inflL2Rate: inflL2.value!.rate
                ? `${inflL2.value!.rate.n}/${inflL2.value!.rate.d}`
                : null,
              inflL2PriceDelta: inflL2.value!.priceDelta.toString(10),
              inflL2QtyDelta: inflL2.value!.quantityDelta.toString(10),
              basketItems: basketItemsSnap.rows,
            };
          }

          return {
            balances: balRes.rows,
            categories: catRes.rows,
            okiAnnual: okiReport.value!.annual,
            waveB: {
              inboxEvents: inboxEventsRes.rows,
              inboxBookings: inboxBookingsRes.rows,
              projectStatuses,
              loans: loansRes.rows,
              contracts: contractsRes.rows,
              contractPayments: contractPaymentsRes.rows,
              contractReminders: contractRemindersRes.rows,
            },
            waveC: waveCSnap,
          };
        },
        { pool: appPool },
      );

    const snapOriginal = await snapshotState(ownerCtx);

    // 6b. For Wave C: verify module off -> 403 -> module on preserves 100% of Wave C data & calculations!
    if (hasWaveC && waveCCarId && waveCFlatId) {
      const withoutWaveC = enabledWaveModules.filter(
        (m) => m !== "asset_costs" && m !== "personal_inflation",
      );
      await withScope(
        ownerCtx,
        (tx) => setEnabledModules(tx, withoutWaveC),
        { pool: appPool },
      );

      await withScope(
        ownerCtx,
        async (tx) => {
          await assert.rejects(
            () =>
              linkAssetParts(
                tx,
                // Even invalid/existing tx checks module gate first
                crypto.randomUUID(),
                [],
                1n,
              ),
            (err: unknown) => err instanceof ForbiddenError,
          );
          await assert.rejects(
            () =>
              getRentalPerformance(
                tx,
                ownerCtx,
                waveCFlatId!,
                { from: "2026-01-01", to: "2026-12-31" },
                { view: "all", now: () => "2026-12-31T12:00:00.000Z" },
              ),
            (err: unknown) => err instanceof ForbiddenError,
          );
          await assert.rejects(
            () =>
              getRentalTaxYearPayload(
                tx,
                ownerCtx,
                2026,
                {},
                () => "2026-12-31T12:00:00.000Z",
              ),
            (err: unknown) => err instanceof ForbiddenError,
          );
          await assert.rejects(
            () =>
              getPersonalInflation(
                tx,
                "mine",
                { from: "2025-01-01", to: "2025-02-01" },
                { from: "2026-01-01", to: "2026-02-01" },
                1,
              ),
            (err: unknown) => err instanceof ForbiddenError,
          );
        },
        { pool: appPool },
      );

      // Re-enable Wave C modules -> verify ZERO data loss and exact calculation parity!
      await withScope(
        ownerCtx,
        (tx) => setEnabledModules(tx, enabledWaveModules),
        { pool: appPool },
      );
      const snapAfterToggle = await snapshotState(ownerCtx);
      assert.deepEqual(snapAfterToggle, snapOriginal);
    }

    // Export #1 -> Restore #1
    const zip1 = await collectAsyncIterable(
      exportAll(ownerCtx, {
        view: "all",
        pool: appPool,
        bootstrapDb: bootstrapPool,
        ...(waveCKeyring ? { keyring: waveCKeyring } : {}),
        ...(waveCDocStorage ? { documentStorage: waveCDocStorage } : {}),
      }),
    );
    const waveDBrokerSecret = "WAVE_D_BROKER_SECRET_SENTINEL_777";
    const waveDBrokerRemoteRef = "WAVE-D-ACCT-SECRET-99";
    const waveEOwnerEmergencySecret = "WAVE_E_OWNER_EMERGENCY_INSTRUCTION_911";
    const waveEPartnerEmergencySecret = "WAVE_E_PARTNER_EMERGENCY_INSTRUCTION_912";
    const waveEChildAlias = "Wave E Child Zosia";
    if (hasWaveE && waveCKeyring && waveCDocStorage) {
      // 1. Emergency Vault private isolation (Owner vs Partner, never exported in standard ZIP)
      await withScope(
        ownerCtx,
        async (tx) => {
          await saveVaultItem(
            tx,
            ownerPrivateScope,
            {
              section: "banks",
              label: "Wave E Owner Bank Record",
              contact: "Wave E Notary",
              instruction: waveEOwnerEmergencySecret,
              last4: "0042",
              location: null,
              publicAddress: null,
            },
            { keyring: waveCKeyring },
          );
          // Owner MUST NEVER see Partner's private emergency item under FORCE RLS
          const listed = await listVaultItems(tx, ownerCtx, {
            view: "all",
            keyring: waveCKeyring,
          });
          assert.equal(listed.items.length, 1);
          assert.equal(listed.items[0]!.instruction, waveEOwnerEmergencySecret);
        },
        { pool: appPool },
      );

      // 2. Guardian-only Child Allowance (60/30/10 split of 100.00 PLN) + closed child-login gate
      const allowanceProgramId = crypto.randomUUID();
      await withScope(
        ownerCtx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.allowance_programs (
               id, workspace_id, scope_id, owner_user_id, visibility,
               alias, currency, guardian_id, cadence, default_grant_minor, next_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::text, 'PLN', $4::uuid, 'monthly', 10000, '2026-05-01')`,
            [allowanceProgramId, workspaceId, sharedScope.scope_id, ownerUserId, waveEChildAlias],
          );
          await tx.client.query(
            `INSERT INTO public.allowance_jars (
               workspace_id, scope_id, owner_user_id, visibility,
               program_id, name, sort_order, bps
             )
             VALUES
               ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'Spend', 0, 6000),
               ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'Save', 1, 3000),
               ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'Share', 2, 1000)`,
            [workspaceId, sharedScope.scope_id, ownerUserId, allowanceProgramId],
          );
          const jars = await grantAllowance(
            tx,
            allowanceProgramId,
            { minor: 10000n, currency: "PLN" },
            "2026-04",
          );
          assert.deepEqual(
            jars.map((j) => j.balance),
            [6000n, 3000n, 1000n],
          );
        },
        { pool: appPool },
      );

      // Child-login gate CLOSED at database schema level
      await assert.rejects(
        () =>
          adminPool.query(
            `INSERT INTO public.memberships (workspace_id, user_id, role, status)
             VALUES ($1::uuid, $2::uuid, 'child', 'active')`,
            [workspaceId, crypto.randomUUID()],
          ),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          (err as { code?: string }).code === "23514",
      );

      // 3. Dedicated pl-business workspace + Accountant Pack boundary + readonly AI tool check
      const bizWs = await createBusinessWorkspaceDetailed(
        ownerUserId,
        "Wave E Studio JDG",
        "PL",
        "5260250995",
        {
          bootstrapDb: bootstrapPool,
          scopePool: appPool,
          keyring: waveCKeyring,
          auditDb: auditPool,
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
        },
      );
      const bizCtx: Ctx = {
        workspace_id: bizWs.workspace.id,
        user_id: ownerUserId,
        role: "owner",
      };
      await withScope(
        bizCtx,
        async (tx) => {
          await setEnabledModules(tx, ["business", "receipts_invoices"]);
          await upsertBusinessReservesForPeriod(tx, { from: "2026-03-01", to: "2026-03-31" }, {
            mode: "manual",
            currency: "PLN",
            reserves: [
              { kind: "vat", amountMinor: "115000", dueOn: "2026-04-25" },
              { kind: "zus", amountMinor: "160000", dueOn: "2026-04-20" },
            ],
          });

          const bizScopeRes = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.scopes
             WHERE workspace_id = app_rls.ctx_workspace_id() AND visibility = 'shared' LIMIT 1`,
          );
          const bizScope: Scope = {
            workspace_id: bizWs.workspace.id,
            scope_id: bizScopeRes.rows[0]!.id,
            owner_user_id: ownerUserId,
            visibility: "shared",
          };
          const bizDocId = await putDocument(
            tx,
            bizScope,
            Readable.from([createWaveSamplePdf("WaveEBizInvoice")]),
            {
              storage: waveCDocStorage,
              keyring: waveCKeyring,
              docType: "invoice",
              originalFilename: "wave-e-fv-01.pdf",
              vendorName: "Wave E Client Sp. z o.o.",
              capturedOn: "2026-03-10",
              currency: "PLN",
              totalMinor: 123000n,
              netMinor: 100000n,
              vatMinor: 23000n,
              vatRateBps: 2300,
              counterpartyTaxId: "5261040828",
            },
          );
          await tx.client.query(
            `INSERT INTO public.business_invoices (
               workspace_id, scope_id, owner_user_id, visibility,
               document_id, direction, invoice_number, issued_on, confirmed_at
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'sale', 'FV/WE/01/2026', '2026-03-10', now())`,
            [bizWs.workspace.id, bizScope.scope_id, ownerUserId, bizDocId],
          );

          // Readonly AI tool (M3v2-60/61): get_business_reserves works in business workspace; 21 tools & 14 skills registered
          assert.equal(READONLY_AI_TOOL_NAMES.length, 21);
          assert.equal(SKILL_NAMES.length, 14);
          const bizToolRes = await executeM3v2ReportTool(
            tx,
            bizCtx,
            "get_business_reserves",
            { period: { from: "2026-03-01", to: "2026-03-31" } },
          );
          assert.ok(bizToolRes, "Expected deterministic get_business_reserves output");
        },
        { pool: appPool },
      );

      // Accountant Pack contains ONLY business invoice & ZERO household private secrets
      const packZip = await collectAsyncIterable(
        accountantPack(
          bizCtx,
          { from: "2026-03-01", to: "2026-03-31" },
          1n,
          undefined,
          {
            pool: appPool,
            bootstrapDb: bootstrapPool,
            keyring: waveCKeyring,
            storage: waveCDocStorage,
          },
        ),
      );
      await assertZipContainsNoPatSecrets(
        packZip,
        [
          waveEOwnerEmergencySecret,
          waveEPartnerEmergencySecret,
          waveEChildAlias,
          "Partner Secret Merchant",
        ],
        "Wave E Accountant Pack",
      );
    }
    if (hasWaveD && waveCKeyring) {
      await withScope(
        ownerCtx,
        async (tx) => {
          // Create a valid 10,000 bp portfolio plan
          const plan = await upsertPortfolioPlan(tx, ownerCtx, crypto.randomUUID(), {
            name: "Wave D 60/40 Plan",
            axis: "asset_class",
            currency: "PLN",
            objective: "squared",
            visibility: "private",
            portfolioIds: [],
            targets: [
              {
                targetKey: "equity",
                label: "Equity",
                instrumentId: null,
                targetBps: 6000,
                lotCostMinor: "10000",
                feeMinor: "0",
                feeBps: 0,
              },
              {
                targetKey: "bond",
                label: "Bonds",
                instrumentId: null,
                targetBps: 4000,
                lotCostMinor: "10000",
                feeMinor: "0",
                feeBps: 0,
              },
            ],
          });
          assert.equal(plan.targets.length, 2);

          // Create a private broker connection with sealed credential & partial Jan+Mar coverage (Feb gap)
          const mockReadOnlyProvider = {
            id: "ibkr",
            version: "3.0.0",
            capabilities: () => ({
              accounts: ["individual"],
              events: ["fill", "dividend"],
              historyFrom: "2026-01-01" as Day,
              gaps: [],
              remoteRevoke: false,
            }),
            connect: async () => ({
              id: crypto.randomUUID(),
              provider: "ibkr",
            }),
            verifyPermissions: async (_c: Ctx, r: { id: Id; provider: string }) => ({
              ref: r,
              verified: true,
              grants: ["read"],
              accounts: [waveDBrokerRemoteRef],
              checkedAt: new Date().toISOString(),
              evidence: "wave-d:test-proof",
            }),
            listAccounts: async () => [
              {
                remoteRef: waveDBrokerRemoteRef,
                label: "Wave D Test",
                kind: "individual",
              },
            ],
            pullEvents: async () => ({
              account: waveDBrokerRemoteRef,
              period: { from: "2026-01-01" as Day, to: "2026-04-01" as Day },
              rows: [],
              next: null,
              gaps: [],
            }),
            pullPositions: async () => [],
            pullBalances: async () => [],
            revoke: async () => undefined,
          };

          const connId = await connectBroker(
            tx,
            ownerCtx,
            mockReadOnlyProvider,
            {
              method: "report",
              secret: new TextEncoder().encode(waveDBrokerSecret),
            },
            [waveDBrokerRemoteRef],
            { keyring: waveCKeyring },
          );
          const accRow = await tx.client.query<{ id: string; scope_id: string }>(
            `SELECT id, scope_id FROM public.broker_accounts WHERE connection_id = $1::uuid LIMIT 1`,
            [connId],
          );
          const baId = accRow.rows[0]!.id;
          const baScopeId = accRow.rows[0]!.scope_id;
          await tx.client.query(
            `INSERT INTO public.broker_coverage (
               workspace_id, scope_id, owner_user_id, visibility,
               broker_account_id, event_kind, from_day, to_day, state
             ) VALUES
               ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'fill', '2026-01-01'::date, '2026-02-01'::date, 'covered'),
               ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'fill', '2026-03-01'::date, '2026-04-01'::date, 'covered')`,
            [ownerCtx.workspace_id, baScopeId, ownerUserId, baId],
          );
        },
        { pool: appPool },
      );

      // Verify Owner's DataHealth detects the missing February broker fill gap in `mine` view,
      // while `ours` view hides Owner's private broker coverage completely!
      const ownerMineHealth = await withScope(
        ownerCtx,
        (tx) =>
          getDataHealth(tx, "mine", {
            from: "2026-01-01",
            to: "2026-04-01",
          }),
        { pool: appPool },
      );
      const febFillGap = ownerMineHealth.value.find(
        (i) =>
          i.code === "STATEMENT_GAP" &&
          i.sourceModule === "broker_sync" &&
          i.params.eventKind === "fill" &&
          i.period.from === "2026-02-01" &&
          i.period.to === "2026-03-01",
      );
      assert.ok(
        febFillGap,
        "Wave D DataHealth must detect the missing February broker fill gap in mine view",
      );

      const ownerOursHealth = await withScope(
        ownerCtx,
        (tx) =>
          getDataHealth(tx, "ours", {
            from: "2026-01-01",
            to: "2026-04-01",
          }),
        { pool: appPool },
      );
      assert.equal(
        ownerOursHealth.value.some((i) => i.sourceModule === "broker_sync"),
        false,
        "Wave D DataHealth ours view must never disclose private broker sources",
      );
    }

    // Re-capture export #1 after Wave D & Wave E additions so restore round-trips Waves A-E
    const zip1Final =
      hasWaveD || hasWaveE
        ? await collectAsyncIterable(
            exportAll(ownerCtx, {
              view: "all",
              pool: appPool,
              bootstrapDb: bootstrapPool,
              ...(waveCKeyring ? { keyring: waveCKeyring } : {}),
              ...(waveCDocStorage ? { documentStorage: waveCDocStorage } : {}),
            }),
          )
        : zip1;

    if (hasWaveB) {
      const forbiddenMarkers = [
        patSecret,
        patHash,
        patPrefix,
        "write:inbox",
        ...(hasWaveD ? [waveDBrokerSecret, waveDBrokerRemoteRef] : []),
        ...(hasWaveE ? [waveEOwnerEmergencySecret, waveEPartnerEmergencySecret] : []),
      ];
      await assertZipContainsNoPatSecrets(
        zip1Final,
        forbiddenMarkers,
        `Wave ${wave} ZIP #1`,
      );
    }
    const restoreWs1 = await createHouseholdWorkspace(
      ownerUserId,
      {
        name: `Wave ${wave} Restore 1`,
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const restoreCtx1: Ctx = {
      workspace_id: restoreWs1.workspace.id,
      user_id: ownerUserId,
      role: "owner",
    };

    const plan1 = await planRestore(restoreCtx1, zip1Final, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: true,
    });
    assert.ok((plan1.counts.accounts ?? 0) >= 2);
    assert.equal(plan1.counts.oki_statements, 1);
    if (hasWaveE) {
      assert.equal(plan1.counts.allowance_programs, 1);
      assert.equal(plan1.counts.allowance_jars, 3);
      assert.equal(plan1.counts.allowance_entries, 3);
    }
    if (hasWaveB) {
      assert.ok((plan1.counts.inbox_events ?? 0) >= 2);
      assert.ok((plan1.counts.inbox_bookings ?? 0) >= 1);
      assert.ok((plan1.counts.projects ?? 0) >= 2);
      assert.ok((plan1.counts.project_parts ?? 0) >= 1);
      assert.ok((plan1.counts.local_parties ?? 0) >= 1);
      assert.ok((plan1.counts.personal_loans ?? 0) >= 1);
      assert.ok((plan1.counts.personal_settlements ?? 0) >= 1);
      assert.ok((plan1.counts.contracts ?? 0) >= 2);
      assert.ok((plan1.counts.contract_payments ?? 0) >= 1);
      assert.ok((plan1.counts.contract_reminders ?? 0) >= 1);
      assert.ok(waveBInboxEventId && waveBPrivatePartyId && waveBPrivateClaimId);
    }

    if (hasWaveC) {
      assert.ok((plan1.counts.asset_cost_parts ?? 0) >= 4);
      assert.ok((plan1.counts.vehicle_energy ?? 0) >= 1);
      assert.ok((plan1.counts.property_profiles ?? 0) >= 1);
      assert.ok((plan1.counts.property_usage ?? 0) >= 1);
      assert.ok((plan1.counts.property_ownership ?? 0) >= 1);
      assert.ok((plan1.counts.rent_dues ?? 0) >= 1);
      assert.ok((plan1.counts.rent_receipts ?? 0) >= 1);
      assert.ok((plan1.counts.rental_deposits ?? 0) >= 2);
      assert.ok((plan1.counts.rental_tax_profiles ?? 0) >= 2);
      assert.ok((plan1.counts.rental_tax_inputs ?? 0) >= 1);
      assert.ok((plan1.counts.rental_tax_classifications ?? 0) >= 1);
      assert.ok((plan1.counts.inflation_baskets ?? 0) >= 1);
      assert.ok((plan1.counts.basket_items ?? 0) >= 3);
    }

    await withScope(
      restoreCtx1,
      (tx) =>
        restoreArchive(tx, restoreCtx1, zip1Final, plan1.digest, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          includePrivate: true,
          includeShared: true,
          ...(waveCKeyring ? { keyring: waveCKeyring } : {}),
          ...(waveCDocStorage ? { documentStorage: waveCDocStorage } : {}),
        }),
      { pool: appPool },
    );

    const snapRestored1 = await snapshotState(restoreCtx1);
    assert.deepEqual(snapRestored1, snapOriginal);

    // Second Export #2 -> Second Restore #2
    const zip2 = await collectAsyncIterable(
      exportAll(restoreCtx1, {
        view: "all",
        pool: appPool,
        bootstrapDb: bootstrapPool,
        ...(waveCKeyring ? { keyring: waveCKeyring } : {}),
        ...(waveCDocStorage ? { documentStorage: waveCDocStorage } : {}),
      }),
    );
    if (hasWaveB) {
      const forbiddenMarkers = [
        patSecret,
        patHash,
        patPrefix,
        "write:inbox",
        ...(hasWaveD ? [waveDBrokerSecret, waveDBrokerRemoteRef] : []),
        ...(hasWaveE ? [waveEOwnerEmergencySecret, waveEPartnerEmergencySecret] : []),
      ];
      await assertZipContainsNoPatSecrets(
        zip2,
        forbiddenMarkers,
        `Wave ${wave} ZIP #2`,
      );
    }
    const restoreWs2 = await createHouseholdWorkspace(
      ownerUserId,
      {
        name: `Wave ${wave} Restore 2`,
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const restoreCtx2: Ctx = {
      workspace_id: restoreWs2.workspace.id,
      user_id: ownerUserId,
      role: "owner",
    };

    const plan2 = await planRestore(restoreCtx2, zip2, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: true,
    });
    assert.equal(plan2.counts.accounts, plan1.counts.accounts);
    assert.equal(plan2.counts.transactions, plan1.counts.transactions);
    assert.equal(plan2.counts.oki_statements, plan1.counts.oki_statements);
    if (hasWaveB) {
      assert.equal(plan2.counts.inbox_events, plan1.counts.inbox_events);
      assert.equal(plan2.counts.inbox_bookings, plan1.counts.inbox_bookings);
      assert.equal(plan2.counts.projects, plan1.counts.projects);
      assert.equal(plan2.counts.project_parts, plan1.counts.project_parts);
      assert.equal(plan2.counts.local_parties, plan1.counts.local_parties);
      assert.equal(plan2.counts.personal_loans, plan1.counts.personal_loans);
      assert.equal(
        plan2.counts.personal_settlements,
        plan1.counts.personal_settlements,
      );
      assert.equal(plan2.counts.contracts, plan1.counts.contracts);
      assert.equal(
        plan2.counts.contract_payments,
        plan1.counts.contract_payments,
      );
      assert.equal(
        plan2.counts.contract_reminders,
        plan1.counts.contract_reminders,
      );
    }

    if (hasWaveC) {
      assert.equal(plan2.counts.asset_cost_parts, plan1.counts.asset_cost_parts);
      assert.equal(plan2.counts.vehicle_energy, plan1.counts.vehicle_energy);
      assert.equal(plan2.counts.property_profiles, plan1.counts.property_profiles);
      assert.equal(plan2.counts.property_usage, plan1.counts.property_usage);
      assert.equal(plan2.counts.property_ownership, plan1.counts.property_ownership);
      assert.equal(plan2.counts.rent_dues, plan1.counts.rent_dues);
      assert.equal(plan2.counts.rent_receipts, plan1.counts.rent_receipts);
      assert.equal(plan2.counts.rental_deposits, plan1.counts.rental_deposits);
      assert.equal(plan2.counts.rental_tax_profiles, plan1.counts.rental_tax_profiles);
      assert.equal(plan2.counts.rental_tax_inputs, plan1.counts.rental_tax_inputs);
      assert.equal(
        plan2.counts.rental_tax_classifications,
        plan1.counts.rental_tax_classifications,
      );
      assert.equal(plan2.counts.inflation_baskets, plan1.counts.inflation_baskets);
      assert.equal(plan2.counts.basket_items, plan1.counts.basket_items);
    }

    if (hasWaveE) {
      assert.equal(plan2.counts.allowance_programs, plan1.counts.allowance_programs);
      assert.equal(plan2.counts.allowance_jars, plan1.counts.allowance_jars);
      assert.equal(plan2.counts.allowance_entries, plan1.counts.allowance_entries);
    }

    await withScope(
      restoreCtx2,
      (tx) =>
        restoreArchive(tx, restoreCtx2, zip2, plan2.digest, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          includePrivate: true,
          includeShared: true,
          ...(waveCKeyring ? { keyring: waveCKeyring } : {}),
          ...(waveCDocStorage ? { documentStorage: waveCDocStorage } : {}),
        }),
      { pool: appPool },
    );

    const snapRestored2 = await snapshotState(restoreCtx2);
    assert.deepEqual(snapRestored2, snapOriginal);

    // C3 verification: restoreArchive MUST recreate active contracts.remind schedules
    // in the restored workspace so scheduled reminders keep firing post-restore!
    if (hasWaveB) {
      const todayWarsaw = getTodayInTimeZone("Europe/Warsaw");
      for (const restoredWs of [restoreWs1, restoreWs2]) {
        const schedRes = await adminPool.query<{
          scope_id: Id;
          enabled: boolean;
          timezone: string;
          actor_user_id: Id;
        }>(
          `SELECT scope_id, enabled, timezone, actor_user_id
           FROM public.job_schedules
           WHERE workspace_id = $1::uuid
             AND kind = $2::text
             AND enabled = true
           ORDER BY scope_id ASC`,
          [restoredWs.workspace.id, CONTRACT_REMIND_JOB_KIND],
        );
        const activeScopeIds = new Set(schedRes.rows.map((r) => r.scope_id));
        assert.equal(activeScopeIds.has(restoredWs.privateScopeId), true);
        assert.equal(activeScopeIds.has(restoredWs.sharedScopeId), true);
        for (const s of schedRes.rows) {
          assert.equal(s.timezone, "Europe/Warsaw");
          assert.equal(s.actor_user_id, ownerUserId);
        }
      }

      // Trigger the restored shared contracts.remind schedule in restoreWs2 via tickSchedules + runJobWithResult
      await adminPool.query(
        `UPDATE public.job_schedules
         SET next_run_at = now() - interval '1 minute'
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND kind = $3::text
           AND enabled = true`,
        [
          restoreWs2.workspace.id,
          restoreWs2.sharedScopeId,
          CONTRACT_REMIND_JOB_KIND,
        ],
      );
      const tickedIds = await tickSchedules({
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      assert.ok(tickedIds.length >= 1);

      const outboxRes = await adminPool.query<{ id: Id }>(
        `SELECT id
         FROM public.job_outbox
         WHERE id = ANY($1::uuid[])
           AND workspace_id = $2::uuid
           AND scope_id = $3::uuid
           AND kind = $4::text`,
        [
          tickedIds,
          restoreWs2.workspace.id,
          restoreWs2.sharedScopeId,
          CONTRACT_REMIND_JOB_KIND,
        ],
      );
      assert.equal(outboxRes.rows.length, 1);

      const scheduledRunRes = await runJobWithResult(outboxRes.rows[0]!.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      assert.equal(scheduledRunRes.outcome, "completed");

      const restoredSharedSentRes = await adminPool.query<{
        id: Id;
        remind_on: string;
        kind: string;
      }>(
        `SELECT cr.id, cr.remind_on::text AS remind_on, cr.kind
         FROM public.contract_reminders AS cr
         JOIN public.contracts AS c
           ON c.workspace_id = cr.workspace_id
          AND c.scope_id = cr.scope_id
          AND c.id = cr.contract_id
         WHERE cr.workspace_id = $1::uuid
           AND cr.scope_id = $2::uuid
           AND c.name = 'Wave B Shared Fiber'
           AND cr.status = 'sent'`,
        [restoreWs2.workspace.id, restoreWs2.sharedScopeId],
      );
      assert.equal(restoredSharedSentRes.rows.length, 1);
      assert.equal(restoredSharedSentRes.rows[0]!.remind_on, todayWarsaw);
      assert.equal(restoredSharedSentRes.rows[0]!.kind, "open");
    }
  } finally {
    if (db) {
      await db.cleanup().catch(() => undefined);
    }
    for (const dir of tempDirsToClean) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
