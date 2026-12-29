import { execFile } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import { promisify } from "node:util";
import { createPgPool } from "../apps/api/src/server.js";

const execFileAsync = promisify(execFile);

export type TestPgPool = ReturnType<typeof createPgPool>;

export interface TestDatabase {
  readonly connectionString: string;
  readonly databaseName: string;
  createPool(
    connectionString?: string,
    poolConfig?: Omit<Parameters<typeof createPgPool>[0], "connectionString">,
  ): TestPgPool;
  createFreshDatabase(): Promise<string>;
  createRestrictedLoginUrl(
    inheritRoles: readonly string[],
    targetConnectionString?: string,
  ): Promise<string>;
  closePools(): Promise<void>;
  cleanup(): Promise<void>;
}

const POSTGRES_TEST_IMAGE =
  process.env.TRESORIUM_TEST_PG_IMAGE ?? "postgres:18.7-alpine";

async function findFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate TCP port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function assertSafeIdentifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(value)) {
    throw new Error(`Unsafe PostgreSQL identifier: ${value}`);
  }
  return value;
}

function replaceDatabaseInUrl(baseUrl: string, databaseName: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function withCredentialsInUrl(
  baseUrl: string,
  username: string,
  password: string,
): string {
  const parsed = new URL(baseUrl);
  parsed.username = username;
  parsed.password = password;
  return parsed.toString();
}

async function waitForPostgres(
  connectionString: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    const pool = createPgPool({
      connectionString,
      connectionTimeoutMillis: 1500,
      max: 1,
    });
    try {
      await pool.query("SELECT 1");
      await pool.end();
      return;
    } catch (err) {
      lastError = err;
      await pool.end().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  const message =
    lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(
    `PostgreSQL did not become ready within ${timeoutMs}ms: ${message}`,
  );
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const trackedPools: TestPgPool[] = [];
  const createdDatabases: string[] = [];
  const createdRoles: string[] = [];

  let containerName: string | null = null;
  let adminBaseUrl: string;
  let primaryDbName: string;

  const envTestUrl = process.env.TEST_DATABASE_URL?.trim();

  if (envTestUrl) {
    adminBaseUrl = envTestUrl;
    primaryDbName = `tresorium_test_${crypto.randomBytes(6).toString("hex")}`;
    await waitForPostgres(adminBaseUrl);

    const adminPool = createPgPool({ connectionString: adminBaseUrl, max: 1 });
    try {
      await adminPool.query(
        `CREATE DATABASE ${assertSafeIdentifier(primaryDbName)}`,
      );
      createdDatabases.push(primaryDbName);
    } finally {
      await adminPool.end();
    }
  } else {
    const port = await findFreePort();
    const password = crypto.randomBytes(16).toString("hex");
    const suffix = crypto.randomBytes(6).toString("hex");
    containerName = `tresorium-pg-test-${suffix}`;
    primaryDbName = "tresorium";
    adminBaseUrl = `postgresql://tresorium:${password}@127.0.0.1:${port}/${primaryDbName}`;

    try {
      await execFileAsync(
        "docker",
        [
          "run",
          "-d",
          "--rm",
          "--name",
          containerName,
          "-e",
          "POSTGRES_USER=tresorium",
          "-e",
          `POSTGRES_PASSWORD=${password}`,
          "-e",
          `POSTGRES_DB=${primaryDbName}`,
          "-p",
          `127.0.0.1:${port}:5432`,
          POSTGRES_TEST_IMAGE,
        ],
        { timeout: 60_000 },
      );

      await waitForPostgres(adminBaseUrl);
    } catch (err) {
      await execFileAsync("docker", ["rm", "-f", "-v", containerName]).catch(
        () => undefined,
      );
      throw err;
    }
  }

  const primaryConnectionString = replaceDatabaseInUrl(
    adminBaseUrl,
    primaryDbName,
  );

  function createPool(
    connectionString = primaryConnectionString,
    poolConfig?: Omit<Parameters<typeof createPgPool>[0], "connectionString">,
  ): TestPgPool {
    const pool = createPgPool({
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 1000,
      ...poolConfig,
      connectionString,
    });
    pool.on("error", () => {
      // Prevent idle backend errors during teardown from crashing Vitest workers
    });
    trackedPools.push(pool);
    return pool;
  }

  async function createFreshDatabase(): Promise<string> {
    const dbName = `tresorium_test_${crypto.randomBytes(6).toString("hex")}`;
    const adminPool = createPgPool({ connectionString: adminBaseUrl, max: 1 });
    try {
      await adminPool.query(`CREATE DATABASE ${assertSafeIdentifier(dbName)}`);
      createdDatabases.push(dbName);
    } finally {
      await adminPool.end();
    }
    return replaceDatabaseInUrl(adminBaseUrl, dbName);
  }

  async function createRestrictedLoginUrl(
    inheritRoles: readonly string[],
    targetConnectionString = primaryConnectionString,
  ): Promise<string> {
    const roleName = assertSafeIdentifier(
      `test_login_${crypto.randomBytes(6).toString("hex")}`,
    );
    const password = crypto.randomBytes(16).toString("hex");
    const safeRoles = inheritRoles.map(assertSafeIdentifier);
    const inRoleClause =
      safeRoles.length > 0 ? ` IN ROLE ${safeRoles.join(", ")}` : "";
    const targetDbName = assertSafeIdentifier(
      new URL(targetConnectionString).pathname.replace(/^\//, ""),
    );

    const pool = createPgPool({
      connectionString: targetConnectionString,
      max: 1,
    });
    try {
      await pool.query(
        `CREATE ROLE ${roleName} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS${inRoleClause}`,
      );
      await pool.query(
        `GRANT CONNECT ON DATABASE ${targetDbName} TO ${roleName}`,
      );
      createdRoles.push(roleName);
    } finally {
      await pool.end();
    }

    return withCredentialsInUrl(targetConnectionString, roleName, password);
  }

  async function closePools(): Promise<void> {
    const poolsToClose = trackedPools.splice(0, trackedPools.length);
    await Promise.all(
      poolsToClose.map((pool) => pool.end().catch(() => undefined)),
    );
  }

  async function cleanup(): Promise<void> {
    await closePools();

    if (containerName) {
      await execFileAsync("docker", ["rm", "-f", "-v", containerName], {
        timeout: 30_000,
      }).catch(() => undefined);
      return;
    }

    const adminPool = createPgPool({ connectionString: adminBaseUrl, max: 1 });
    try {
      for (const dbName of createdDatabases) {
        const safeDb = assertSafeIdentifier(dbName);
        await adminPool
          .query(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
            [safeDb],
          )
          .catch(() => undefined);
        await adminPool
          .query(`DROP DATABASE IF EXISTS ${safeDb}`)
          .catch(() => undefined);
      }

      for (const roleName of createdRoles) {
        const safeRole = assertSafeIdentifier(roleName);
        await adminPool
          .query(`DROP ROLE IF EXISTS ${safeRole}`)
          .catch(() => undefined);
      }
    } finally {
      await adminPool.end().catch(() => undefined);
    }
  }

  return {
    connectionString: primaryConnectionString,
    databaseName: primaryDbName,
    createPool,
    createFreshDatabase,
    createRestrictedLoginUrl,
    closePools,
    cleanup,
  };
}
