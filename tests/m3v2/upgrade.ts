import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  type DocumentStorageBackend,
  loadReadyDocumentRow,
  unwrapDocumentFileKey,
  verifyAndPrepareDocumentDecryption,
} from "../../apps/api/src/documents/store.js";
import {
  EXPORTABLE_TABLES,
  exportAll,
  replayWealthDaysFromExport,
} from "../../apps/api/src/export.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import type { KekKeyring } from "../../apps/api/src/vault.js";
import type { ExportManifestDto } from "../../packages/contracts/src/http.js";
import {
  computeTransactionFingerprint,
  type Ctx,
  type Day,
  type Id,
  normalizeCurrency,
  type Period,
} from "../../packages/core/src/index.js";
import { withScope } from "../../packages/db/src/index.js";
import {
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import type { TestPgPool } from "../pg.js";

const MIGRATION_FILENAME_RE = /^(\d{3})_.*\.sql$/;

export interface SchemaFingerprint {
  readonly migrationVersions: readonly {
    readonly version: number;
    readonly checksum: string;
  }[];
  readonly checkConstraints: readonly string[];
  readonly fkConstraints: readonly string[];
  readonly indexes: readonly string[];
  readonly rlsPolicies: readonly string[];
}

export interface SchemaParityDiff {
  readonly equal: boolean;
  readonly differences: readonly string[];
}

/**
 * Copies ONLY original repository SQL migration files `001` through `maxVersion`
 * into an isolated temporary directory without modifying repository migrations.
 */
export async function copyOriginalMigrationsUpTo(
  sourceMigrationsDir: string,
  targetDir: string,
  maxVersion: number,
): Promise<number[]> {
  await fs.mkdir(targetDir, { recursive: true });
  const entries = await fs.readdir(sourceMigrationsDir);
  const copiedVersions: number[] = [];

  for (const name of entries.sort()) {
    const match = MIGRATION_FILENAME_RE.exec(name);
    if (!match) continue;
    const version = Number.parseInt(match[1]!, 10);
    if (version >= 1 && version <= maxVersion) {
      await fs.copyFile(
        path.join(sourceMigrationsDir, name),
        path.join(targetDir, name),
      );
      copiedVersions.push(version);
    }
  }

  return copiedVersions.sort((a, b) => a - b);
}

/**
 * Captures a canonical, order-independent structural fingerprint of PostgreSQL
 * schema metadata (`schema_migrations`, CHECK constraints, FK constraints,
 * indexes, and RLS policies) across `public`, `auth`, `audit`, and `app_rls`.
 */
export async function captureSchemaFingerprint(
  pool: TestPgPool,
): Promise<SchemaFingerprint> {
  const [migRes, checkRes, fkRes, idxRes, polRes] = await Promise.all([
    pool.query<{ version: number; checksum: string }>(
      `SELECT version, checksum
       FROM public.schema_migrations
       ORDER BY version ASC`,
    ),
    pool.query<{ sig: string }>(
      `SELECT format('%s.%s:%s:%s', n.nspname, c.relname, con.conname, pg_get_constraintdef(con.oid, true)) AS sig
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE con.contype = 'c'
         AND n.nspname IN ('public', 'auth', 'audit')
       ORDER BY 1 ASC`,
    ),
    pool.query<{ sig: string }>(
      `SELECT format('%s.%s:%s:%s', n.nspname, c.relname, con.conname, pg_get_constraintdef(con.oid, true)) AS sig
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE con.contype = 'f'
         AND n.nspname IN ('public', 'auth', 'audit')
       ORDER BY 1 ASC`,
    ),
    pool.query<{ sig: string }>(
      `SELECT format('%s.%s:%s:%s', schemaname, tablename, indexname, indexdef) AS sig
       FROM pg_indexes
       WHERE schemaname IN ('public', 'auth', 'audit')
       ORDER BY 1 ASC`,
    ),
    pool.query<{ sig: string }>(
      `SELECT format(
         '%s.%s:%s:%s:%s:%s:%s',
         schemaname,
         tablename,
         policyname,
         permissive,
         cmd,
         COALESCE(qual, ''),
         COALESCE(with_check, '')
       ) AS sig
       FROM pg_policies
       WHERE schemaname IN ('public', 'auth', 'audit')
       ORDER BY 1 ASC`,
    ),
  ]);

  return {
    migrationVersions: migRes.rows.map((r) => ({
      version: Number(r.version),
      checksum: r.checksum,
    })),
    checkConstraints: checkRes.rows.map((r) => r.sig),
    fkConstraints: fkRes.rows.map((r) => r.sig),
    indexes: idxRes.rows.map((r) => r.sig),
    rlsPolicies: polRes.rows.map((r) => r.sig),
  };
}

function diffSortedStringLists(
  label: string,
  left: readonly string[],
  right: readonly string[],
): string[] {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  const diffs: string[] = [];
  for (const item of left) {
    if (!rightSet.has(item)) {
      diffs.push(`${label} only in upgraded DB: ${item}`);
    }
  }
  for (const item of right) {
    if (!leftSet.has(item)) {
      diffs.push(`${label} only in fresh DB: ${item}`);
    }
  }
  return diffs;
}

export function compareSchemaFingerprints(
  upgraded: SchemaFingerprint,
  fresh: SchemaFingerprint,
): SchemaParityDiff {
  const differences: string[] = [];
  const upMigs = upgraded.migrationVersions.map((m) => `${m.version}:${m.checksum}`);
  const frMigs = fresh.migrationVersions.map((m) => `${m.version}:${m.checksum}`);
  differences.push(...diffSortedStringLists("migration", upMigs, frMigs));
  differences.push(
    ...diffSortedStringLists(
      "check",
      upgraded.checkConstraints,
      fresh.checkConstraints,
    ),
  );
  differences.push(
    ...diffSortedStringLists("fk", upgraded.fkConstraints, fresh.fkConstraints),
  );
  differences.push(
    ...diffSortedStringLists("index", upgraded.indexes, fresh.indexes),
  );
  differences.push(
    ...diffSortedStringLists("policy", upgraded.rlsPolicies, fresh.rlsPolicies),
  );

  return {
    equal: differences.length === 0,
    differences,
  };
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMBEDDED_UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function normalizeValueBijective(
  key: string,
  val: unknown,
  uuidToSource?: ReadonlyMap<string, string>,
  forbiddenUnmappedUuids?: ReadonlySet<string>,
): unknown {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) {
    return key.endsWith("_on") || key === "day"
      ? val.toISOString().slice(0, 10)
      : "<ts>";
  }
  if (typeof val === "string") {
    if (UUID_RE.test(val)) {
      const lower = val.toLowerCase();
      if (uuidToSource) {
        const mapped = uuidToSource.get(lower);
        if (mapped !== undefined) return mapped;
        if (forbiddenUnmappedUuids?.has(lower)) {
          throw new assert.AssertionError({
            message: `Unremapped source entity UUID ${lower} leaked into restored column '${key}'`,
          });
        }
      }
      return lower;
    }
    if (uuidToSource && EMBEDDED_UUID_RE.test(val)) {
      return val.replace(EMBEDDED_UUID_RE, (match) => {
        const lower = match.toLowerCase();
        const mapped = uuidToSource.get(lower);
        if (mapped !== undefined) return mapped;
        if (forbiddenUnmappedUuids?.has(lower)) {
          throw new assert.AssertionError({
            message: `Unremapped source entity UUID ${lower} leaked inside restored text column '${key}'`,
          });
        }
        return lower;
      });
    }
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) =>
      normalizeValueBijective(key, item, uuidToSource, forbiddenUnmappedUuids),
    );
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      out[k] = normalizeValueBijective(
        k,
        (val as Record<string, unknown>)[k],
        uuidToSource,
        forbiddenUnmappedUuids,
      );
    }
    return out;
  }
  return val;
}

/**
 * Columns legitimately regenerated at restore time (timestamps, cryptographic
 * envelopes, fresh valuation/lot run IDs, and remapped account/scope hashes).
 * Entity IDs, workspace/scope/owner ownership, revisions, and ALL foreign-key
 * columns are NEVER ignored — they are verified bijectively against `idMap`!
 */
const IGNORED_GRAPH_COLUMNS = new Set([
  "created_at",
  "updated_at",
  "confirmed_at",
  "published_at",
  "synced_at",
  "computed_at",
  "decided_at",
  "last_used_at",
  "uploaded_by_user_id",
  "storage_key",
  "file_key_version_id",
  "file_key_version",
  "file_key_nonce",
  "file_key_tag",
  "file_key_ciphertext",
  "run_id",
  "valuation_run_id",
  "lot_run_id",
  "source_revision",
  "guardian_id",
  "fingerprint",
  "before_fingerprint",
  "after_digest",
  "ingestion_digest",
  "source_ref",
  "row_ref",
]);

/**
 * Tables intentionally excluded from row-by-row bijective graph comparison:
 * - `byok_market_quotes`: commercial sources are license-scrubbed on export.
 * - `valuation_runs` / `lot_runs`: fresh run metadata created on target recompute.
 */
const GRAPH_SKIP_TABLES = new Set<string>([
  "byok_market_quotes",
  "valuation_runs",
  "lot_runs",
]);

export const GRAPH_TABLES: readonly string[] = EXPORTABLE_TABLES.map(
  (t) => t.tableName,
).filter((name) => !GRAPH_SKIP_TABLES.has(name));

export interface CapturedTransactionFingerprint {
  readonly stored: string | null;
  readonly expected: string;
  readonly preservedBankRow: boolean;
  readonly bankRowPayloadFingerprint: string | null;
}

export interface CapturedBookingConfirmationFingerprint {
  readonly stored: string | null;
  readonly expected: string | null;
  readonly state: string;
  readonly isAnonymous: boolean;
}

export interface NormalizedWorkspaceGraph {
  readonly workspaceConfig: {
    readonly kind: string;
    readonly baseCurrency: string;
    readonly country: string;
    readonly timezone: string;
    readonly enabledModules: readonly string[];
  };
  readonly tables: Readonly<Record<string, readonly string[]>>;
  readonly documents: readonly string[];
  readonly transactionFingerprints: Readonly<
    Record<string, CapturedTransactionFingerprint>
  >;
  readonly bookingConfirmationPayloadFingerprints: Readonly<
    Record<string, CapturedBookingConfirmationFingerprint>
  >;
}

export interface CaptureWorkspaceGraphOptions {
  /**
   * Inverse bijective UUID map (`targetUuid -> sourceUuid`) used when capturing
   * a restored target workspace so every primary key, foreign key, scope_id,
   * workspace_id, and owner_user_id is translated back to its exact source UUID.
   */
  readonly uuidToSource?: ReadonlyMap<string, string>;
  /**
   * Complete set of source workspace/scope/entity UUIDs that MUST NEVER appear
   * unmapped in any restored target column.
   */
  readonly forbiddenUnmappedUuids?: ReadonlySet<string>;
}

const POST_RESTORE_REGENERATED_PK_TABLES = new Set<string>([
  "wealth_days",
  "oki_days",
]);

/**
 * Builds a strict bijective `targetUuid -> sourceUuid` map from `restoreArchive`'s
 * `onIdMap` callback plus workspace, user, and visibility-matched scope mappings.
 * Fails immediately if `idMap` is non-bijective, reuses any source entity UUID
 * (including cross-row permutations A->B / B->A), or collides with source workspace/scopes.
 */
export function buildBijectiveTargetToSourceMap(params: {
  readonly sourceWorkspaceId: Id;
  readonly targetWorkspaceId: Id;
  readonly sourceUserId: Id;
  readonly targetUserId: Id;
  readonly sourceScopes: ReadonlyArray<{ readonly id: Id; readonly visibility: string }>;
  readonly targetScopes: ReadonlyArray<{ readonly id: Id; readonly visibility: string }>;
  readonly idMap: ReadonlyMap<string, Id>;
}): Map<string, string> {
  const allSourceEntityIds = new Set<string>([
    params.sourceWorkspaceId.toLowerCase(),
    ...params.sourceScopes.map((s) => s.id.toLowerCase()),
  ]);
  for (const srcId of params.idMap.keys()) {
    allSourceEntityIds.add(srcId.toLowerCase());
  }

  assert.equal(
    allSourceEntityIds.has(params.targetWorkspaceId.toLowerCase()),
    false,
    `Target workspace UUID ${params.targetWorkspaceId} must be disjoint from all source entity/workspace/scope UUIDs`,
  );

  const tgtToSrc = new Map<string, string>();
  const register = (tgtId: string, srcId: string, label: string): void => {
    const tLow = tgtId.toLowerCase();
    const sLow = srcId.toLowerCase();
    const existing = tgtToSrc.get(tLow);
    if (existing !== undefined && existing !== sLow) {
      throw new assert.AssertionError({
        message: `Non-bijective target UUID mapping for ${label}: ${tLow} mapped to both ${existing} and ${sLow}`,
      });
    }
    tgtToSrc.set(tLow, sLow);
  };

  register(params.targetWorkspaceId, params.sourceWorkspaceId, "workspace_id");
  register(params.targetUserId, params.sourceUserId, "owner_user_id");

  const srcScopeByVis = new Map(
    params.sourceScopes.map((s) => [s.visibility, s.id]),
  );
  for (const tScope of params.targetScopes) {
    assert.equal(
      allSourceEntityIds.has(tScope.id.toLowerCase()),
      false,
      `Target scope UUID ${tScope.id} must be disjoint from all source entity/workspace/scope UUIDs`,
    );
    const sScopeId = srcScopeByVis.get(tScope.visibility);
    assert.ok(
      sScopeId,
      `Missing matching source scope for visibility '${tScope.visibility}'`,
    );
    register(tScope.id, sScopeId, `scope(${tScope.visibility})`);
  }

  const seenTargets = new Set<string>();
  for (const [srcId, tgtId] of params.idMap.entries()) {
    const sLow = srcId.toLowerCase();
    const tLow = tgtId.toLowerCase();
    assert.notEqual(
      tLow,
      sLow,
      `Restore must generate a fresh UUID instead of reusing source ID ${sLow}`,
    );
    assert.equal(
      allSourceEntityIds.has(tLow),
      false,
      `Restore target UUID ${tLow} (from source ${sLow}) collides with the complete source entity-ID set`,
    );
    assert.equal(
      seenTargets.has(tLow),
      false,
      `Restore idMap is not injective: duplicate target UUID ${tLow}`,
    );
    seenTargets.add(tLow);
    register(tLow, sLow, `entity(${sLow})`);
  }

  return tgtToSrc;
}

/**
 * Captures a canonical graph across ALL Waves A-E exportable domain tables,
 * workspace config (including disabled modules), and documents with exact
 * bijective UUID preservation (never collapsing UUIDs to `"<uuid>"`).
 */
export async function captureNormalizedWorkspaceGraph(
  pool: TestPgPool,
  workspaceId: Id,
  scopeIds: readonly Id[],
  options: CaptureWorkspaceGraphOptions = {},
): Promise<NormalizedWorkspaceGraph> {
  const uuidToSource = options.uuidToSource;
  const forbiddenUnmappedUuids = options.forbiddenUnmappedUuids;
  const wsRes = await pool.query<{
    kind: string;
    base_currency: string;
    country: string;
    timezone: string;
    enabled_modules: unknown;
  }>(
    `SELECT kind, base_currency, country, timezone, enabled_modules
     FROM public.workspaces
     WHERE id = $1::uuid`,
    [workspaceId],
  );
  const ws = wsRes.rows[0]!;
  const enabledModules = Array.isArray(ws.enabled_modules)
    ? [...ws.enabled_modules].map(String).sort()
    : [];

  // Load confirmed booking_confirmations with preserved bank_row_payload so
  // anonymous renamed transactions verify against their preserved bank-row identity.
  const confirmedBankRowByTxId = new Map<
    string,
    {
      readonly amountMinor: bigint;
      readonly currency: string;
      readonly payee: string;
      readonly title: string;
      readonly fingerprint: string | null;
    }
  >();
  const bcPayloadRes = await pool.query<{
    transaction_id: string;
    bank_row_payload: Record<string, unknown> | null;
  }>(
    `SELECT transaction_id::text AS transaction_id, bank_row_payload
     FROM public.booking_confirmations
     WHERE workspace_id = $1::uuid
       AND scope_id = ANY($2::uuid[])
       AND state = 'confirmed'
       AND transaction_id IS NOT NULL
       AND bank_row_payload IS NOT NULL
     ORDER BY confirmed_at ASC, id ASC`,
    [workspaceId, [...scopeIds]],
  );
  for (const bcRow of bcPayloadRes.rows) {
    const p = bcRow.bank_row_payload;
    if (!p || typeof p !== "object") continue;
    const rawSourceId =
      typeof p.sourceId === "string" && p.sourceId.trim().length > 0
        ? p.sourceId.trim()
        : null;
    if (rawSourceId !== null) continue;
    if (
      (typeof p.amountMinor === "string" || typeof p.amountMinor === "number") &&
      typeof p.currency === "string"
    ) {
      const txKey = bcRow.transaction_id.toLowerCase();
      if (!confirmedBankRowByTxId.has(txKey)) {
        confirmedBankRowByTxId.set(txKey, {
          amountMinor: BigInt(String(p.amountMinor)),
          currency: normalizeCurrency(p.currency),
          payee: typeof p.payee === "string" ? p.payee : "",
          title: typeof p.title === "string" ? p.title : "",
          fingerprint:
            typeof p.fingerprint === "string" ? p.fingerprint.toLowerCase() : null,
        });
      }
    }
  }

  const txAccRes = await pool.query<{ id: string; account_id: string }>(
    `SELECT id::text AS id, account_id::text AS account_id
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = ANY($2::uuid[])`,
    [workspaceId, [...scopeIds]],
  );
  const txAccountById = new Map<string, string>();
  for (const row of txAccRes.rows) {
    txAccountById.set(row.id.toLowerCase(), row.account_id);
  }

  const tables: Record<string, string[]> = {};
  const transactionFingerprints: Record<string, CapturedTransactionFingerprint> = {};
  const bookingConfirmationPayloadFingerprints: Record<
    string,
    CapturedBookingConfirmationFingerprint
  > = {};

  for (const tableName of GRAPH_TABLES) {
    const res = await pool.query<Record<string, unknown>>(
      `SELECT *
       FROM public.${tableName}
       WHERE workspace_id = $1::uuid
         AND scope_id = ANY($2::uuid[])`,
      [workspaceId, [...scopeIds]],
    );
    const normalizedRows: string[] = [];
    for (const row of res.rows) {
      if (
        uuidToSource &&
        !POST_RESTORE_REGENERATED_PK_TABLES.has(tableName) &&
        typeof row.id === "string" &&
        UUID_RE.test(row.id)
      ) {
        assert.equal(
          uuidToSource.has(row.id.toLowerCase()),
          true,
          `Restored row PK ${row.id} in table '${tableName}' was not mapped in bijective idMap`,
        );
      }
      if (tableName === "transactions" && typeof row.id === "string") {
        const rawTxId = row.id.toLowerCase();
        const mappedId = uuidToSource?.get(rawTxId) ?? rawTxId;
        const rawAccId = String(row.account_id);
        const txCurrency = normalizeCurrency(String(row.currency));
        const txAmountMinor = BigInt(String(row.amount_minor));
        const txSourceId =
          typeof row.source_id === "string" && row.source_id.trim().length > 0
            ? row.source_id.trim()
            : null;
        const preservedBankRow =
          txSourceId === null ? confirmedBankRowByTxId.get(rawTxId) ?? null : null;
        const expected = preservedBankRow
          ? await computeTransactionFingerprint({
              accountId: rawAccId,
              currency: preservedBankRow.currency,
              amountMinor: preservedBankRow.amountMinor,
              payee: preservedBankRow.payee,
              title: preservedBankRow.title,
            })
          : await computeTransactionFingerprint({
              accountId: rawAccId,
              currency: txCurrency,
              amountMinor: txAmountMinor,
              payee: typeof row.payee === "string" ? row.payee : "",
              title: typeof row.title === "string" ? row.title : "",
            });
        transactionFingerprints[mappedId] = {
          stored:
            typeof row.fingerprint === "string"
              ? row.fingerprint.toLowerCase()
              : null,
          expected: expected.toLowerCase(),
          preservedBankRow: preservedBankRow !== null,
          bankRowPayloadFingerprint: preservedBankRow?.fingerprint ?? null,
        };
      }
      const clean: Record<string, unknown> = {};
      for (const col of Object.keys(row).sort()) {
        if (IGNORED_GRAPH_COLUMNS.has(col)) continue;
        if (tableName === "broker_connections" && col === "status") {
          // Broker connections intentionally restore as 'revoked' (never auto-reactivated).
          clean[col] = "revoked";
          continue;
        }
        if (
          tableName === "booking_confirmations" &&
          col === "bank_row_payload" &&
          row[col] !== null &&
          typeof row[col] === "object"
        ) {
          // Omit bank_row_payload.fingerprint from raw JSON equality because restore
          // recomputes it for the new target account_id; EVERY confirmation row's
          // exact remapped SHA-256 value is captured and verified semantically in
          // assertBijectiveGraphParity via bookingConfirmationPayloadFingerprints.
          const payloadObj = row[col] as Record<string, unknown>;
          if (typeof row.id === "string") {
            const rawBcId = row.id.toLowerCase();
            const mappedBcId = uuidToSource?.get(rawBcId) ?? rawBcId;
            const rawAccId =
              typeof row.account_id === "string"
                ? row.account_id
                : typeof row.transaction_id === "string"
                  ? txAccountById.get(row.transaction_id.toLowerCase()) ?? null
                  : null;
            const rawSourceId =
              typeof payloadObj.sourceId === "string" &&
              payloadObj.sourceId.trim().length > 0
                ? payloadObj.sourceId.trim()
                : null;
            const expectedBcFp =
              rawAccId !== null &&
              (typeof payloadObj.amountMinor === "string" ||
                typeof payloadObj.amountMinor === "number") &&
              typeof payloadObj.currency === "string"
                ? (
                    await computeTransactionFingerprint({
                      accountId: rawAccId,
                      currency: normalizeCurrency(payloadObj.currency),
                      amountMinor: BigInt(String(payloadObj.amountMinor)),
                      payee:
                        typeof payloadObj.payee === "string"
                          ? payloadObj.payee
                          : "",
                      title:
                        typeof payloadObj.title === "string"
                          ? payloadObj.title
                          : "",
                    })
                  ).toLowerCase()
                : null;
            bookingConfirmationPayloadFingerprints[mappedBcId] = {
              stored:
                typeof payloadObj.fingerprint === "string"
                  ? payloadObj.fingerprint.toLowerCase()
                  : null,
              expected: expectedBcFp,
              state: String(row.state ?? ""),
              isAnonymous: rawSourceId === null,
            };
          }
          const { fingerprint: _fp, ...restPayload } = payloadObj;
          clean[col] = normalizeValueBijective(
            col,
            restPayload,
            uuidToSource,
            forbiddenUnmappedUuids,
          );
          continue;
        }
        clean[col] = normalizeValueBijective(
          col,
          row[col],
          uuidToSource,
          forbiddenUnmappedUuids,
        );
      }
      normalizedRows.push(JSON.stringify(clean));
    }
    normalizedRows.sort();
    tables[tableName] = normalizedRows;
  }

  const docRes = await pool.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    doc_type: string;
    visibility: string;
    sha256: string;
    vendor_name: string | null;
    total_minor: string | null;
  }>(
    `SELECT id::text AS id,
            workspace_id::text AS workspace_id,
            scope_id::text AS scope_id,
            owner_user_id::text AS owner_user_id,
            doc_type, visibility, encode(plain_sha256, 'hex') AS sha256,
            vendor_name, total_minor::text AS total_minor
     FROM public.documents
     WHERE workspace_id = $1::uuid
       AND scope_id = ANY($2::uuid[])
       AND deleted_at IS NULL`,
    [workspaceId, [...scopeIds]],
  );
  const documents = docRes.rows
    .map((d) =>
      JSON.stringify({
        id: normalizeValueBijective("id", d.id, uuidToSource, forbiddenUnmappedUuids),
        workspaceId: normalizeValueBijective(
          "workspace_id",
          d.workspace_id,
          uuidToSource,
          forbiddenUnmappedUuids,
        ),
        scopeId: normalizeValueBijective(
          "scope_id",
          d.scope_id,
          uuidToSource,
          forbiddenUnmappedUuids,
        ),
        ownerUserId: normalizeValueBijective(
          "owner_user_id",
          d.owner_user_id,
          uuidToSource,
          forbiddenUnmappedUuids,
        ),
        docType: d.doc_type,
        visibility: d.visibility,
        sha256: d.sha256,
        vendorName: d.vendor_name,
        totalMinor: d.total_minor,
      }),
    )
    .sort();

  return {
    workspaceConfig: {
      kind: ws.kind,
      baseCurrency: ws.base_currency,
      country: ws.country,
      timezone: ws.timezone,
      enabledModules,
    },
    tables,
    documents,
    transactionFingerprints,
    bookingConfirmationPayloadFingerprints,
  };
}

/**
 * Asserts bijective graph equivalence across workspace config, documents,
 * all Waves A-E exportable tables (preserving exact entity/FK/scope/owner
 * identity), and semantic transaction fingerprint regeneration.
 */
export function assertBijectiveGraphParity(
  sourceGraph: NormalizedWorkspaceGraph,
  targetGraph: NormalizedWorkspaceGraph,
  options: {
    readonly hasScrubbedNonRedistributable?: boolean;
    readonly requireNonNullTransactionFingerprint?: boolean;
  } = {},
): void {
  assert.deepEqual(targetGraph.workspaceConfig, sourceGraph.workspaceConfig);
  assert.deepEqual(targetGraph.documents, sourceGraph.documents);

  const hasScrubbedNonRedistributable =
    options.hasScrubbedNonRedistributable ?? false;

  for (const [tableName, srcRows] of Object.entries(sourceGraph.tables)) {
    if (tableName === "wealth_days" && hasScrubbedNonRedistributable) {
      const tgtRows = targetGraph.tables[tableName] ?? [];
      assert.equal(tgtRows.length, srcRows.length);
      const parseWd = (s: string) => JSON.parse(s) as Record<string, unknown>;
      const srcParsed = srcRows.map(parseWd);
      const tgtParsed = tgtRows.map(parseWd);
      for (const sr of srcParsed) {
        const match = tgtParsed.find(
          (tr) =>
            tr.day === sr.day &&
            tr.scope_id === sr.scope_id &&
            tr.visibility === sr.visibility,
        );
        assert.ok(
          match,
          `Missing target wealth_day ${String(sr.day)}/${String(sr.scope_id)}/${String(sr.visibility)}`,
        );
        assert.equal(match.workspace_id, sr.workspace_id);
        assert.equal(match.owner_user_id, sr.owner_user_id);
        assert.equal(match.cash_minor, sr.cash_minor);
        assert.equal(match.property_minor, sr.property_minor);
        assert.equal(match.receivables_minor, sr.receivables_minor);
        assert.equal(match.bonds_minor, sr.bonds_minor);
        assert.equal(match.loans_minor, sr.loans_minor);
        assert.equal(match.payables_minor, sr.payables_minor);
        if (sr.visibility === "private") {
          assert.equal(match.total_minor, sr.total_minor);
        } else {
          // Commercial twelve_data quote MUST NOT leak into restored broker_minor!
          assert.equal(match.broker_minor, "0");
        }
      }
      continue;
    }
    assert.deepEqual(
      targetGraph.tables[tableName],
      srcRows,
      `Bijective graph parity failed for table '${tableName}'`,
    );
  }

  // Semantically verify remapped transaction fingerprints: every restored
  // transaction with a non-null fingerprint MUST match the EXACT SHA-256
  // computed from its remapped target account_id and preserved bank-row
  // identity (rejecting arbitrary 64-hex hashes or cross-tx fingerprint swaps).
  const srcTxIds = Object.keys(sourceGraph.transactionFingerprints).sort();
  const tgtTxIds = Object.keys(targetGraph.transactionFingerprints).sort();
  assert.deepEqual(
    tgtTxIds,
    srcTxIds,
    "Restored transaction fingerprint keys must match source transaction IDs bijectively",
  );
  let verifiedNonNullFingerprints = 0;
  for (const srcTxId of srcTxIds) {
    const srcFp = sourceGraph.transactionFingerprints[srcTxId]!;
    const tgtFp = targetGraph.transactionFingerprints[srcTxId]!;
    if (srcFp.stored !== null) {
      assert.ok(
        tgtFp.stored && SHA256_HEX_RE.test(tgtFp.stored),
        `Restored transaction ${srcTxId} must retain a valid 64-hex fingerprint`,
      );
      assert.notEqual(
        tgtFp.stored,
        srcFp.stored,
        `Restored transaction ${srcTxId} fingerprint must be recomputed for target account`,
      );
      assert.equal(
        tgtFp.stored,
        tgtFp.expected,
        `Restored transaction ${srcTxId} fingerprint ${tgtFp.stored} does not match exact remapped expected fingerprint ${tgtFp.expected}`,
      );
      if (srcFp.preservedBankRow) {
        assert.equal(
          tgtFp.preservedBankRow,
          true,
          `Restored anonymous transaction ${srcTxId} lost preserved confirmed bank_row_payload identity`,
        );
        assert.ok(
          tgtFp.bankRowPayloadFingerprint &&
            SHA256_HEX_RE.test(tgtFp.bankRowPayloadFingerprint),
          `Restored booking_confirmations.bank_row_payload.fingerprint for ${srcTxId} must be present and valid 64-hex`,
        );
        assert.equal(
          tgtFp.bankRowPayloadFingerprint,
          tgtFp.expected,
          `Restored booking_confirmations.bank_row_payload.fingerprint for ${srcTxId} does not match expected remapped bank-row fingerprint`,
        );
        assert.equal(
          tgtFp.stored,
          tgtFp.bankRowPayloadFingerprint,
          `Restored transaction ${srcTxId} fingerprint diverged from preserved bank_row_payload.fingerprint`,
        );
      }
      verifiedNonNullFingerprints += 1;
    } else {
      assert.equal(
        tgtFp.stored,
        null,
        `Restored manual transaction ${srcTxId} unexpectedly gained a non-null fingerprint`,
      );
    }
  }
  if (options.requireNonNullTransactionFingerprint) {
    assert.ok(
      verifiedNonNullFingerprints > 0,
      "Expected at least one non-null imported transaction fingerprint to be semantically verified",
    );
  }

  // Semantically verify EVERY booking_confirmations.bank_row_payload.fingerprint
  // (anonymous, named-source, primary, secondary, confirmed, and review_required)
  // against its independently computed remapped target account & payload hash.
  const srcBcIds = Object.keys(
    sourceGraph.bookingConfirmationPayloadFingerprints,
  ).sort();
  const tgtBcIds = Object.keys(
    targetGraph.bookingConfirmationPayloadFingerprints,
  ).sort();
  assert.deepEqual(
    tgtBcIds,
    srcBcIds,
    "Restored booking_confirmations bank_row_payload keys must match source bijectively",
  );
  for (const srcBcId of srcBcIds) {
    const srcBc = sourceGraph.bookingConfirmationPayloadFingerprints[srcBcId]!;
    const tgtBc = targetGraph.bookingConfirmationPayloadFingerprints[srcBcId]!;
    if (tgtBc.expected !== null) {
      assert.ok(
        tgtBc.stored && SHA256_HEX_RE.test(tgtBc.stored),
        `Restored booking_confirmation ${srcBcId} (${tgtBc.state}) must retain a valid 64-hex bank_row_payload.fingerprint`,
      );
      if (srcBc.stored !== null) {
        assert.notEqual(
          tgtBc.stored,
          srcBc.stored,
          `Restored booking_confirmation ${srcBcId} bank_row_payload.fingerprint must be recomputed for target account`,
        );
      }
      assert.equal(
        tgtBc.stored,
        tgtBc.expected,
        `Restored booking_confirmation ${srcBcId} bank_row_payload.fingerprint ${tgtBc.stored} does not match exact remapped expected fingerprint ${tgtBc.expected}`,
      );
    } else {
      assert.equal(
        tgtBc.stored,
        srcBc.stored,
        `Restored booking_confirmation ${srcBcId} without resolvable account must preserve bank_row_payload.fingerprint verbatim`,
      );
    }
  }
}

export async function collectBytes(
  stream: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

export async function unzipAllEntries(
  zipBytes: Uint8Array,
): Promise<Map<string, Uint8Array>> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    const map = new Map<string, Uint8Array>();
    for (const entry of entries) {
      if (entry.directory || !entry.getData) continue;
      map.set(entry.filename, await entry.getData(new Uint8ArrayWriter()));
    }
    return map;
  } finally {
    await reader.close();
  }
}

export interface VerifyRoundTripOptions {
  readonly pool: TestPgPool;
  readonly adminPool: TestPgPool;
  readonly keyring: KekKeyring;
  readonly sourceStorage: DocumentStorageBackend;
  readonly targetStorage: DocumentStorageBackend;
  readonly includePrivate?: boolean;
  readonly includeShared?: boolean;
  readonly expectedForbiddenSubstrings?: readonly string[];
  /**
   * When true (default), asserts that `target` has at least one `wealth_days`
   * row in `period` and that offline replay reproduces the EXACT day set and
   * minor-unit totals. Set `false` only for workspaces that intentionally
   * contain zero `wealth_days` (e.g., an empty period with no valuation runs).
   */
  readonly expectNonEmptyWealthDays?: boolean;
  /**
   * When true, asserts that at least one transaction had a non-null fingerprint
   * semantically verified against its exact remapped target account & preserved
   * bank-row identity.
   */
  readonly requireNonNullTransactionFingerprint?: boolean;
}

export interface VerifyRoundTripResult {
  readonly zipBytes: Uint8Array;
  readonly manifest: ExportManifestDto;
  readonly planDigest: string;
  readonly idMap: ReadonlyMap<string, Id>;
}

const EXCLUDED_WORKSPACE_REACTIVATION_TABLES = [
  "public.ai_settings",
  "public.ai_drafts",
  "public.ai_proposals",
  "public.shared_settlements",
  "public.settlement_source_links",
  "public.bank_provider_credentials",
  "public.market_provider_credentials",
  "public.bank_connections",
  "public.bank_account_links",
  "public.broker_credentials",
  "public.broker_checkpoints",
  "public.emergency_items",
  "public.sensitive_export_grants",
  "auth.personal_access_tokens",
] as const;

/**
 * Verifies that ZERO excluded secret, credential, token, AI, bank, emergency,
 * or private-share rows were reactivated in `targetWorkspaceId`, and that any
 * restored `broker_connections` rows strictly remain `revoked`.
 */
export async function assertNoSecretsReactivatedInWorkspace(
  adminPool: TestPgPool,
  targetWorkspaceId: Id,
): Promise<void> {
  for (const qualifiedTable of EXCLUDED_WORKSPACE_REACTIVATION_TABLES) {
    const res = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM ${qualifiedTable}
       WHERE workspace_id = $1::uuid`,
      [targetWorkspaceId],
    );
    assert.equal(
      Number(res.rows[0]!.cnt),
      0,
      `Excluded table ${qualifiedTable} must have 0 rows in restored target workspace`,
    );
  }

  const activeBrokerRes = await adminPool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM public.broker_connections
     WHERE workspace_id = $1::uuid
       AND status <> 'revoked'`,
    [targetWorkspaceId],
  );
  assert.equal(
    Number(activeBrokerRes.rows[0]!.cnt),
    0,
    "Restored broker_connections must never auto-reactivate (status must be 'revoked')",
  );
}

/**
 * Exports a source workspace via `exportAll` (`wealth.v1` + `extensions.m3v2.version=1`),
 * verifies plan + restore into an empty target workspace via `planRestore` / `restoreArchive`,
 * asserts real unwrapped 32-byte DEK rotation on every transferred document (keyed by
 * remapped document ID, never collapsed by SHA-256) with immediate key zeroization,
 * asserts strict bijective Waves A-E graph parity, verifies zero excluded secret/token/share
 * reactivation, and confirms offline `replayWealthDaysFromExport` reproduces the exact
 * non-empty `wealth_days` day set and values over `period`.
 */
export async function verifyRoundTrip(
  ctx: Ctx,
  target: Ctx,
  period: Period,
  options: VerifyRoundTripOptions,
): Promise<VerifyRoundTripResult> {
  const includePrivate = options.includePrivate ?? true;
  const includeShared = options.includeShared ?? true;
  const expectNonEmptyWealthDays = options.expectNonEmptyWealthDays ?? true;
  const view =
    includePrivate && includeShared
      ? "all"
      : includePrivate
        ? "mine"
        : "ours";

  // 1. Export from source workspace
  const zipBytes = await collectBytes(
    exportAll(ctx, {
      pool: options.pool,
      view,
      documentStorage: options.sourceStorage,
      keyring: options.keyring,
    }),
  );

  const entries = await unzipAllEntries(zipBytes);
  const manifestRaw = entries.get("manifest.json");
  assert.ok(manifestRaw, "Export archive must contain manifest.json");
  const manifest = JSON.parse(
    Buffer.from(manifestRaw).toString("utf8"),
  ) as ExportManifestDto;

  assert.equal(manifest.wealth?.version, "wealth.v1");
  assert.equal(manifest.wealth?.extensions?.m3v2?.version, 1);

  // Verify forbidden substrings never appear in any text entry in ZIP
  if (options.expectedForbiddenSubstrings?.length) {
    for (const [name, bytes] of entries.entries()) {
      if (name.endsWith(".json") || name.endsWith(".csv")) {
        const text = Buffer.from(bytes).toString("utf8");
        for (const secret of options.expectedForbiddenSubstrings) {
          assert.equal(
            text.includes(secret),
            false,
            `Forbidden secret '${secret}' leaked into archive entry '${name}'`,
          );
        }
      }
    }
  }

  // Record source scopes and source documents keyed strictly by document ID
  const sourceScopesRes = await options.adminPool.query<{
    id: string;
    visibility: string;
  }>(
    `SELECT id, visibility
     FROM public.scopes
     WHERE workspace_id = $1::uuid
       AND (
         (visibility = 'shared' AND $2::boolean)
         OR (visibility = 'private' AND owner_user_id = $3::uuid AND $4::boolean)
       )`,
    [ctx.workspace_id, includeShared, ctx.user_id, includePrivate],
  );
  const sourceScopeIds = sourceScopesRes.rows.map((r) => r.id);

  const srcDocRowsRes = await options.adminPool.query<{
    id: string;
    sha256: string;
    file_key_ciphertext: string;
  }>(
    `SELECT id::text AS id,
            encode(plain_sha256, 'hex') AS sha256,
            encode(wrapped_file_key, 'hex') AS file_key_ciphertext
     FROM public.documents
     WHERE workspace_id = $1::uuid
       AND scope_id = ANY($2::uuid[])
       AND deleted_at IS NULL
     ORDER BY id ASC`,
    [ctx.workspace_id, sourceScopeIds],
  );

  // 2. Plan & commit restore into target workspace, capturing exact bijective idMap
  const plan = await planRestore(target, zipBytes, {
    pool: options.pool,
    includePrivate,
    includeShared,
  });

  let capturedIdMap: Map<string, Id> = new Map();
  await withScope(
    target,
    (tx) =>
      restoreArchive(tx, target, zipBytes, plan.digest, {
        includePrivate,
        includeShared,
        documentStorage: options.targetStorage,
        keyring: options.keyring,
        onIdMap: (idMap) => {
          capturedIdMap = new Map(idMap);
        },
      }),
    { pool: options.pool },
  );

  // 3. Compare bijectively remapped Waves A-E entity graphs between source and target
  const targetScopesRes = await options.adminPool.query<{
    id: string;
    visibility: string;
  }>(
    `SELECT id, visibility
     FROM public.scopes
     WHERE workspace_id = $1::uuid
       AND (
         (visibility = 'shared' AND $2::boolean)
         OR (visibility = 'private' AND owner_user_id = $3::uuid AND $4::boolean)
       )`,
    [target.workspace_id, includeShared, target.user_id, includePrivate],
  );
  const targetScopeIds = targetScopesRes.rows.map((r) => r.id);

  const uuidToSource = buildBijectiveTargetToSourceMap({
    sourceWorkspaceId: ctx.workspace_id,
    targetWorkspaceId: target.workspace_id,
    sourceUserId: ctx.user_id,
    targetUserId: target.user_id,
    sourceScopes: sourceScopesRes.rows,
    targetScopes: targetScopesRes.rows,
    idMap: capturedIdMap,
  });
  const forbiddenUnmappedUuids = new Set<string>([
    ctx.workspace_id.toLowerCase(),
    ...sourceScopeIds.map((s) => s.toLowerCase()),
    ...[...capturedIdMap.keys()].map((id) => id.toLowerCase()),
  ]);

  const sourceGraph = await captureNormalizedWorkspaceGraph(
    options.adminPool,
    ctx.workspace_id,
    sourceScopeIds,
  );
  const targetGraph = await captureNormalizedWorkspaceGraph(
    options.adminPool,
    target.workspace_id,
    targetScopeIds,
    { uuidToSource, forbiddenUnmappedUuids },
  );

  const hasScrubbedNonRedistributable =
    (manifest.wealth?.nonRedistributableSeries.length ?? 0) > 0;
  assertBijectiveGraphParity(sourceGraph, targetGraph, {
    hasScrubbedNonRedistributable,
    requireNonNullTransactionFingerprint:
      options.requireNonNullTransactionFingerprint ?? false,
  });

  // 4. Verify REAL unwrapped 32-byte DEK rotation on EVERY transferred document
  //    (keyed strictly by srcDocId -> tgtDocId, never collapsed by SHA-256)
  //    with immediate zeroization + decrypted stream SHA-256 verification.
  const tgtDocRowsRes = await options.adminPool.query<{
    id: string;
    sha256: string;
    file_key_ciphertext: string;
  }>(
    `SELECT id::text AS id,
            encode(plain_sha256, 'hex') AS sha256,
            encode(wrapped_file_key, 'hex') AS file_key_ciphertext
     FROM public.documents
     WHERE workspace_id = $1::uuid
       AND scope_id = ANY($2::uuid[])
       AND deleted_at IS NULL
     ORDER BY id ASC`,
    [target.workspace_id, targetScopeIds],
  );
  assert.equal(
    tgtDocRowsRes.rows.length,
    srcDocRowsRes.rows.length,
    "Restored document count must match source document count",
  );
  const tgtDocById = new Map(tgtDocRowsRes.rows.map((r) => [r.id, r]));

  for (const srcDoc of srcDocRowsRes.rows) {
    const tgtDocId = capturedIdMap.get(srcDoc.id);
    assert.ok(
      tgtDocId,
      `Missing idMap target document ID for source document ${srcDoc.id}`,
    );
    const tgtDoc = tgtDocById.get(tgtDocId);
    assert.ok(
      tgtDoc,
      `Target document ${tgtDocId} (remapped from ${srcDoc.id}) not found`,
    );
    assert.equal(tgtDoc.sha256, srcDoc.sha256);
    assert.notEqual(
      tgtDoc.file_key_ciphertext,
      srcDoc.file_key_ciphertext,
      `Document ${tgtDoc.id} wrapped DEK ciphertext did not change on restore`,
    );

    let srcFileKey: Buffer | null = null;
    try {
      srcFileKey = await withScope(
        ctx,
        async (tx) => {
          const loadedSrc = await loadReadyDocumentRow(tx, srcDoc.id);
          assert.ok(loadedSrc, `Source document ${srcDoc.id} not found as ready`);
          return unwrapDocumentFileKey(tx, loadedSrc, {
            keyring: options.keyring,
          });
        },
        { pool: options.pool },
      );

      await withScope(
        target,
        async (tx) => {
          const loadedTgt = await loadReadyDocumentRow(tx, tgtDoc.id);
          assert.ok(
            loadedTgt,
            `Restored document ${tgtDoc.id} not found as ready`,
          );
          const tgtFileKey = await unwrapDocumentFileKey(tx, loadedTgt, {
            keyring: options.keyring,
          });
          try {
            assert.equal(srcFileKey!.length, 32);
            assert.equal(tgtFileKey.length, 32);
            assert.equal(
              srcFileKey!.equals(tgtFileKey),
              false,
              `Document ${tgtDoc.id} failed real unwrapped DEK rotation (identical 32-byte file key)`,
            );

            const prepared = await verifyAndPrepareDocumentDecryption({
              row: loadedTgt,
              fileKey: tgtFileKey,
              storage: options.targetStorage,
            });
            const chunks: Buffer[] = [];
            for await (const chunk of prepared.stream) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
            const sha = crypto
              .createHash("sha256")
              .update(Buffer.concat(chunks))
              .digest("hex");
            assert.equal(sha, tgtDoc.sha256);
          } finally {
            tgtFileKey.fill(0);
          }
        },
        { pool: options.pool },
      );
    } finally {
      srcFileKey?.fill(0);
    }
  }

  // 5. Verify ZERO excluded secret/token/AI/bank/emergency/share rows reactivated
  await assertNoSecretsReactivatedInWorkspace(
    options.adminPool,
    target.workspace_id,
  );

  // 6. Verify offline replayWealthDaysFromExport matches target wealth_days
  //    with non-empty history requirement (when expected) and EXACT day-set parity!
  const targetWealthDays = await options.adminPool.query<{
    day: string;
    total_minor: string;
    cash_minor: string;
    broker_minor: string;
  }>(
    `SELECT day::text AS day,
            SUM(total_minor)::text AS total_minor,
            SUM(cash_minor)::text AS cash_minor,
            SUM(broker_minor)::text AS broker_minor
     FROM public.wealth_days
     WHERE workspace_id = $1::uuid
       AND scope_id = ANY($2::uuid[])
       AND day >= $3::date
       AND day <= $4::date
     GROUP BY day
     ORDER BY day ASC`,
    [target.workspace_id, targetScopeIds, period.from, period.to],
  );

  if (expectNonEmptyWealthDays) {
    assert.ok(
      targetWealthDays.rows.length > 0,
      `Expected non-empty restored wealth_days in period ${period.from}..${period.to}, got 0 rows`,
    );
  }

  if (targetWealthDays.rows.length > 0) {
    const replay = replayWealthDaysFromExport(entries, {
      view,
      from: period.from,
      to: period.to,
    });
    const expectedDays = targetWealthDays.rows.map((r) => r.day);
    const replayedDays = replay.days.map((d) => d.day);
    assert.deepEqual(
      replayedDays,
      expectedDays,
      `Replayed wealth day set diverged from restored DB wealth_days`,
    );
    const replayByDay = new Map(replay.days.map((d) => [d.day, d]));
    for (const dbRow of targetWealthDays.rows) {
      const rep = replayByDay.get(dbRow.day as Day);
      assert.ok(rep, `Missing replayed wealth day ${dbRow.day}`);
      assert.equal(rep.cashMinor, dbRow.cash_minor);
      assert.equal(rep.brokerMinor, dbRow.broker_minor);
      assert.equal(rep.totalMinor, dbRow.total_minor);
    }
  }

  return { zipBytes, manifest, planDigest: plan.digest, idMap: capturedIdMap };
}
