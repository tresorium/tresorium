import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

async function findFreePort() {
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

async function writeSecretFile(dir, name, value) {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, value, { mode: 0o444 });
  await fs.chmod(filePath, 0o444);
  return filePath;
}

export async function createComposeHarness(options = {}) {
  const repoRoot = options.cwd ?? REPO_ROOT;
  const projectName =
    options.projectName ??
    `tresorium-test-${crypto.randomBytes(6).toString("hex")}`;
  const appPort = options.appPort ?? (await findFreePort());
  const postgresUser = options.postgresUser ?? "tresorium";
  const postgresDb = options.postgresDb ?? "tresorium";

  const secretsDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "tresorium-secrets-"),
  );
  await fs.chmod(secretsDir, 0o700);

  const postgresPassword = crypto.randomBytes(24).toString("hex");
  const sessionSecret = crypto.randomBytes(32).toString("hex");
  const masterEncryptionKey = crypto.randomBytes(32).toString("hex");

  await writeSecretFile(secretsDir, "postgres_password", postgresPassword);
  await writeSecretFile(secretsDir, "session_secret", sessionSecret);
  await writeSecretFile(
    secretsDir,
    "master_encryption_key",
    masterEncryptionKey,
  );

  const env = {
    ...process.env,
    COMPOSE_PROJECT_NAME: projectName,
    APP_PORT: String(appPort),
    POSTGRES_USER: postgresUser,
    POSTGRES_DB: postgresDb,
    TRESORIUM_SECRETS_DIR: secretsDir,
  };

  async function compose(args, execOptions = {}) {
    const fullArgs = [
      "compose",
      "-p",
      projectName,
      "-f",
      path.join(repoRoot, "compose.yaml"),
      ...args,
    ];
    return await execFileAsync("docker", fullArgs, {
      cwd: repoRoot,
      env,
      maxBuffer: 20 * 1024 * 1024,
      timeout: execOptions.timeout ?? 300_000,
    });
  }

  async function services() {
    const { stdout } = await compose(["config", "--services"]);
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  async function configJson() {
    const { stdout } = await compose(["config", "--format", "json"]);
    return JSON.parse(stdout);
  }

  async function up({ build = true, wait = true, waitTimeout = 120 } = {}) {
    const args = ["up", "-d"];
    if (build) args.push("--build");
    if (wait) args.push("--wait", "--wait-timeout", String(waitTimeout));
    return await compose(args, { timeout: 360_000 });
  }

  async function down({ volumes = false, removeOrphans = true, rmi } = {}) {
    const args = ["down"];
    if (volumes) args.push("-v");
    if (removeOrphans) args.push("--remove-orphans");
    if (rmi) args.push("--rmi", rmi);
    return await compose(args, { timeout: 120_000 });
  }

  async function psql(sql) {
    const { stdout } = await compose([
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      postgresUser,
      "-d",
      postgresDb,
      "-v",
      "ON_ERROR_STOP=1",
      "-tAc",
      sql,
    ]);
    return stdout.trim();
  }

  async function waitForReady(timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${appPort}/health/ready`);
        if (res.status === 200) {
          return res;
        }
        lastError = new Error(`Unexpected status ${res.status}`);
      } catch (err) {
        lastError = err;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(
      `Service did not become ready within ${timeoutMs}ms: ${lastError?.message ?? "unknown error"}`,
    );
  }

  async function cleanup() {
    try {
      await down({ volumes: true, removeOrphans: true, rmi: "local" });
    } catch {
      // Ignore cleanup errors if the stack was never created (e.g. RED phase)
    } finally {
      await fs.rm(secretsDir, { recursive: true, force: true });
    }
  }

  return {
    repoRoot,
    projectName,
    appPort,
    baseUrl: `http://127.0.0.1:${appPort}`,
    secretsDir,
    env,
    compose,
    services,
    configJson,
    up,
    down,
    psql,
    waitForReady,
    cleanup,
  };
}
