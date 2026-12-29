import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;

// Fixed 64-bit PostgreSQL advisory lock key dedicated to Tresorium schema migrations
export const DEFAULT_MIGRATION_LOCK_KEY = 6076001386670936405n;

const MIGRATION_FILE_PATTERN = /^(\d+)_([A-Za-z0-9][A-Za-z0-9_-]*)\.sql$/;

export interface MigrationFile {
  readonly version: number;
  readonly name: string;
  readonly filePath: string;
  readonly sql: string;
  readonly checksum: string;
}

export interface MigrateOptions {
  readonly connectionString?: string;
  readonly clientConfig?: pg.ClientConfig;
  readonly migrationsDir?: string;
  readonly lockKey?: bigint;
}

export interface MigrateResult {
  readonly appliedVersions: number[];
}

export class MigrationChecksumError extends Error {
  readonly version: number;
  readonly migrationName: string;
  readonly expectedChecksum: string;
  readonly actualChecksum: string;

  constructor(params: {
    version: number;
    name: string;
    expectedChecksum: string;
    actualChecksum: string;
  }) {
    super(
      `Migration checksum mismatch for version ${params.version} (${params.name}): expected ${params.expectedChecksum}, got ${params.actualChecksum}`,
    );
    this.name = "MigrationChecksumError";
    this.version = params.version;
    this.migrationName = params.name;
    this.expectedChecksum = params.expectedChecksum;
    this.actualChecksum = params.actualChecksum;
  }
}

export function getDefaultMigrationsDir(): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../migrations",
  );
}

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

export function resolveMigrationClientConfig(
  options: Pick<MigrateOptions, "connectionString" | "clientConfig"> = {},
): pg.ClientConfig {
  if (options.clientConfig) {
    return {
      connectionTimeoutMillis: 10_000,
      application_name: "tresorium_migrator",
      ...options.clientConfig,
    };
  }

  if (options.connectionString !== undefined) {
    const trimmed = options.connectionString.trim();
    if (!trimmed) {
      throw new Error("Migration connectionString is empty");
    }
    return {
      connectionString: trimmed,
      connectionTimeoutMillis: 10_000,
      application_name: "tresorium_migrator",
    };
  }

  const migrationUrl =
    process.env.MIGRATION_DATABASE_URL?.trim() ||
    readSecretFile(
      process.env.MIGRATION_DATABASE_URL_FILE,
      "MIGRATION_DATABASE_URL_FILE",
    );
  if (migrationUrl) {
    return {
      connectionString: migrationUrl,
      connectionTimeoutMillis: 10_000,
      application_name: "tresorium_migrator",
    };
  }

  const databaseUrl =
    process.env.DATABASE_URL?.trim() ||
    readSecretFile(process.env.DATABASE_URL_FILE, "DATABASE_URL_FILE");
  if (databaseUrl) {
    return {
      connectionString: databaseUrl,
      connectionTimeoutMillis: 10_000,
      application_name: "tresorium_migrator",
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
    const user = process.env.PGUSER?.trim() || "tresorium";
    const database = process.env.PGDATABASE?.trim() || "tresorium";
    const password = process.env.PGPASSWORD?.trim() || passwordFromFile;

    return {
      host,
      port: Number.isFinite(port) ? port : 5432,
      user,
      database,
      password,
      connectionTimeoutMillis: 10_000,
      application_name: "tresorium_migrator",
    };
  }

  throw new Error(
    "Database configuration missing for migrations: set MIGRATION_DATABASE_URL, DATABASE_URL, or PGHOST",
  );
}

export async function loadMigrationFiles(
  migrationsDir: string = getDefaultMigrationsDir(),
): Promise<MigrationFile[]> {
  const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
  const migrations: MigrationFile[] = [];
  const seenVersions = new Set<number>();

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".sql")) continue;

    const match = MIGRATION_FILE_PATTERN.exec(entry.name);
    if (!match) {
      throw new Error(
        `Invalid migration filename "${entry.name}" in ${migrationsDir}; expected NNN_name.sql`,
      );
    }

    const version = Number.parseInt(match[1]!, 10);
    if (!Number.isSafeInteger(version) || version <= 0) {
      throw new Error(
        `Invalid migration version in filename "${entry.name}"`,
      );
    }
    if (seenVersions.has(version)) {
      throw new Error(
        `Duplicate migration version ${version} in ${migrationsDir}`,
      );
    }
    seenVersions.add(version);

    const filePath = path.join(migrationsDir, entry.name);
    const sqlContent = await fs.readFile(filePath, "utf8");
    const checksum = crypto
      .createHash("sha256")
      .update(sqlContent, "utf8")
      .digest("hex");

    migrations.push({
      version,
      name: entry.name,
      filePath,
      sql: sqlContent,
      checksum,
    });
  }

  migrations.sort((a, b) => a.version - b.version);
  return migrations;
}

export async function getExpectedMigrationVersions(
  migrationsDir: string = getDefaultMigrationsDir(),
): Promise<number[]> {
  const files = await loadMigrationFiles(migrationsDir);
  return files.map((file) => file.version);
}

interface AppliedMigrationRow {
  version: number;
  name: string;
  checksum: string;
}

export async function migrate(
  options: MigrateOptions = {},
): Promise<MigrateResult> {
  const migrationsDir = options.migrationsDir ?? getDefaultMigrationsDir();
  const lockKey = options.lockKey ?? DEFAULT_MIGRATION_LOCK_KEY;
  const migrations = await loadMigrationFiles(migrationsDir);
  const clientConfig = resolveMigrationClientConfig(options);

  const client = new Client(clientConfig);
  let clientError: Error | null = null;
  client.on("error", (err) => {
    // Capture asynchronous connection/backend errors so Node.js never crashes with an unhandled 'error' event
    clientError ??= err instanceof Error ? err : new Error(String(err));
  });
  await client.connect();

  let lockAcquired = false;
  try {
    // Acquire dedicated session-level advisory lock before touching schema_migrations
    await client.query("SELECT pg_catalog.pg_advisory_lock($1::bigint)", [
      lockKey.toString(),
    ]);
    lockAcquired = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version integer PRIMARY KEY CHECK (version > 0),
        name text NOT NULL,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
      REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;
    `);

    const appliedResult = await client.query<AppliedMigrationRow>(
      "SELECT version, name, checksum FROM public.schema_migrations ORDER BY version ASC",
    );

    const appliedByVersion = new Map<number, AppliedMigrationRow>();
    for (const row of appliedResult.rows) {
      appliedByVersion.set(Number(row.version), {
        version: Number(row.version),
        name: row.name,
        checksum: row.checksum,
      });
    }

    const migrationsByVersion = new Map<number, MigrationFile>();
    for (const migration of migrations) {
      migrationsByVersion.set(migration.version, migration);
    }

    const maxDiskVersion = migrations.reduce(
      (max, migration) => Math.max(max, migration.version),
      0,
    );

    // Verify integrity of every already-applied migration before applying any new ones
    for (const [version, applied] of appliedByVersion.entries()) {
      const diskMigration = migrationsByVersion.get(version);
      if (!diskMigration) {
        if (version <= maxDiskVersion) {
          throw new Error(
            `Missing historical migration file for applied version ${version} ("${applied.name}") in ${migrationsDir}`,
          );
        }
        // Applied version is newer than the highest on-disk migration (rolling upgrade tolerance)
        continue;
      }
      if (applied.checksum !== diskMigration.checksum) {
        throw new MigrationChecksumError({
          version,
          name: diskMigration.name,
          expectedChecksum: applied.checksum,
          actualChecksum: diskMigration.checksum,
        });
      }
      if (applied.name !== diskMigration.name) {
        throw new Error(
          `Migration name mismatch for version ${version}: recorded "${applied.name}", found "${diskMigration.name}"`,
        );
      }
    }

    // Apply each pending migration inside its own transaction
    for (const migration of migrations) {
      if (appliedByVersion.has(migration.version)) {
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query(
          "INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
          [migration.version, migration.name, migration.checksum],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      }
    }

    const finalResult = await client.query<{ version: number }>(
      "SELECT version FROM public.schema_migrations ORDER BY version ASC",
    );
    if (clientError) {
      throw clientError;
    }
    const appliedVersions = finalResult.rows.map((row) => Number(row.version));

    return { appliedVersions };
  } finally {
    if (lockAcquired) {
      await client
        .query("SELECT pg_catalog.pg_advisory_unlock($1::bigint)", [
          lockKey.toString(),
        ])
        .catch(() => undefined);
    }
    await client.end().catch(() => undefined);
  }
}
