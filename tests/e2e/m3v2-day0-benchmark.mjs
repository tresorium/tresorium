#!/usr/bin/env node
/**
 * Real-Browser 10-Trial Day-0 Benchmark (File Selection -> HTTP Preview -> Sankey Paint)
 *
 * Boots the real compiled Tresorium server (`apps/api/dist/server.js`), static SPA
 * (`apps/web/dist`), and an isolated PostgreSQL 18.7 container pinned to the same
 * 2-vCPU set (`--cpuset-cpus=0,1 --memory=1g --memory-swap=1g` by default), blocks
 * ALL outbound HTTP on both server (`undici` dispatcher + `globalThis.fetch` + throwing
 * FX providers) and browser (`page.route`), and runs 10 real Chromium trials on the
 * exact 3,000-row yearly `pl-mbank` CSV (`1,126` qualified, `842` matched, `284` unmatched).
 *
 * Enforced 2 vCPU / 4 GiB aggregate invocation (3 GiB host scope + 1 GiB Postgres = 4 GiB):
 *   systemd-run --user --scope -p CPUQuota=200% -p MemoryMax=3G -- \
 *     taskset -c 0,1 node tests/e2e/m3v2-day0-benchmark.mjs
 *
 * Pass `--allow-unconstrained` ONLY for ad-hoc unconstrained developer runs.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "@playwright/test";
import { buildServer, createPgPool } from "../../apps/api/dist/server.js";
import { createKeyring } from "../../apps/api/dist/vault.js";
import { enumerateCalendarDays } from "../../packages/core/dist/index.js";
import { migrate } from "../../packages/db/dist/index.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const TRIALS = Number.parseInt(process.env.BENCH_TRIALS ?? "10", 10);
const ALLOW_UNCONSTRAINED = process.argv.includes("--allow-unconstrained");
const POSTGRES_IMAGE =
  process.env.TRESORIUM_TEST_PG_IMAGE ?? "postgres:18.7-alpine";
const PG_CPUSET = process.env.BENCH_PG_CPUSET ?? "0,1";
const PG_MEMORY = process.env.BENCH_PG_MEMORY ?? "1g";
const MAX_AGGREGATE_MEMORY_BYTES = 4 * 1024 ** 3; // 4 GiB hard aggregate ceiling

const providersRequire = createRequire(
  new URL("../../packages/providers/package.json", import.meta.url),
);
const undiciRuntime = providersRequire("undici");

const KNOWN_POLISH_MERCHANTS = [
  "ZAKUP KARTA BIEDRONKA 1234 WARSZAWA",
  "PLATNOSC KARTA LIDL SP Z OO KRAKOW",
  "SKLEP ZABKA NANO POZNAN",
  "DINO POLSKA MARKET 812",
  "AUCHAN POLSKA PIASECZNO",
  "ALDI SP Z OO WROCLAW",
  "KAUFLAND POLSKA KATOWICE",
  "PKN ORLEN STACJA 104",
  "BP STACJA PALIW 0312",
  "SHELL POLSKA V-POWER",
  "CIRCLE K POLSKA 041",
  "ROSSMANN SDP DROGERIA",
  "DROGERIA HEBE WARSZAWA",
  "NETFLIX.COM SUBSKRYPCJA",
  "SPOTIFY AB STOCKHOLM",
  "GOOGLE *YOUTUBE PREMIUM",
  "PKP INTERCITY S.A. BILET",
  "UBER *TRIP WARSZAWA",
  "BOLT PRZEJAZD KRAKOW",
  "CITY-NAV JAKDOJADE",
  "PRZELEWY24*PYSZNE.PL",
  "GLOVOAPP WARSZAWA",
  "UBER *EATS WARSZAWA",
  "PAYU *ALLEGRO.PL",
  "AMAZON.PL ZAKUPY",
  "INPOST PACZKOMAT WAW123",
  "DPD POLSKA KURIER",
  "ORANGE POLSKA ABONAMENT",
  "P4 SP Z OO PLAY",
  "T-MOBILE POLSKA ABONAMENT",
  "POLKOMTEL PLUS GSM",
  "DOZ APTEKA WARSZAWA",
  "APTEKA DR.MAX WROCLAW",
];

const UNMATCHED_QUALIFIED_MERCHANTS = [
  "PIEKARNIA RZEMIESLNICZA",
  "KWIACIARNIA LILIA",
  "PAYU S.A.",
  "BP",
  "PLUS",
  "WARSZTAT SAMOCHODOWY KOWALSKI",
  "SALON FRYZJERSKI STYL",
  "KSIEGARNIA KAMERALNA",
  "PRALNIA CHEMICZNA CENTRUM",
  "STOLARZ MEBLE NA WYMIAR",
];

function formatPlnCsvAmount(minor) {
  const sign = minor < 0n ? "-" : "";
  const abs = minor < 0n ? -minor : minor;
  const whole = abs / 100n;
  const cents = (abs % 100n).toString().padStart(2, "0");
  return `${sign}${whole.toString()},${cents}`;
}

function buildYearly3000RowCsv() {
  const days2025 = enumerateCalendarDays("2025-01-01", "2025-12-31");
  const lines = [
    "mBank S.A. Bankowość Detaliczna;",
    "#Klient;JAN KOWALSKI;",
    "#Za okres;2025-01-01;2025-12-31;",
    "#Waluta;PLN;",
    "",
    "#Data operacji;#Opis operacji;#Rachunek;#Kategoria;#Kwota;",
  ];

  let seq = 0;
  const pushRow = (day, desc, minor) => {
    seq += 1;
    lines.push(
      `${day};${desc} REF${String(seq).padStart(4, "0")};eKonto 1140...;Inne;${formatPlnCsvAmount(minor)} PLN;`,
    );
  };

  for (let m = 1; m <= 12; m += 1) {
    const mm = String(m).padStart(2, "0");
    pushRow(`2025-${mm}-01`, "WYNAGRODZENIE PRACODAWCA SP Z OO", 950_000n);
    pushRow(`2025-${mm}-15`, "PREMIA PROJEKTOWA PRACODAWCA", 150_000n);
  }

  for (let i = 0; i < 842; i += 1) {
    const day = days2025[i % days2025.length];
    const merchant = KNOWN_POLISH_MERCHANTS[i % KNOWN_POLISH_MERCHANTS.length];
    const minor = -BigInt(1_500 + ((i * 137) % 18_500));
    pushRow(day, merchant, minor);
  }

  for (let i = 0; i < 284; i += 1) {
    const day = days2025[(i * 3) % days2025.length];
    const merchant =
      UNMATCHED_QUALIFIED_MERCHANTS[i % UNMATCHED_QUALIFIED_MERCHANTS.length];
    const minor = -BigInt(2_200 + ((i * 97) % 14_000));
    pushRow(day, merchant, minor);
  }

  for (let i = 0; i < 1_650; i += 1) {
    const day = days2025[(i * 7) % days2025.length];
    const minor = -BigInt(5_000 + (i % 50) * 100);
    pushRow(day, "PRZELEW WLASNY NA KONTO OSZCZEDNOSCIOWE", minor);
  }

  for (let i = 0; i < 50; i += 1) {
    const day = days2025[(i * 5) % days2025.length];
    pushRow(day, "ZWROT ZAKUPU ALLEGRO", BigInt(3_500 + i * 50));
  }
  for (let i = 0; i < 50; i += 1) {
    const day = days2025[(i * 5 + 2) % days2025.length];
    pushRow(day, "ZWROT SPOTIFY KOREKTA", -BigInt(1_999 + i * 10));
  }

  for (let i = 0; i < 100; i += 1) {
    const day = days2025[(i * 3 + 1) % days2025.length];
    pushRow(day, "BLOKADA KARTY BIEDRONKA", -BigInt(1_000 + i * 25));
  }

  assert.equal(seq, 3_000, "Yearly CSV fixture must contain exactly 3,000 rows");
  return lines.join("\n");
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not find free port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(sorted, p) {
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

function parseCpuList(raw) {
  if (!raw || typeof raw !== "string") return [];
  const out = new Set();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.includes("-")) {
      const [aStr, bStr] = trimmed.split("-");
      const a = Number.parseInt(aStr, 10);
      const b = Number.parseInt(bStr, 10);
      if (!Number.isInteger(a) || !Number.isInteger(b) || b < a) {
        throw new Error(`Invalid CPU range '${trimmed}' in '${raw}'`);
      }
      for (let c = a; c <= b; c += 1) out.add(c);
    } else {
      const c = Number.parseInt(trimmed, 10);
      if (!Number.isInteger(c)) {
        throw new Error(`Invalid CPU id '${trimmed}' in '${raw}'`);
      }
      out.add(c);
    }
  }
  return [...out].sort((x, y) => x - y);
}

function parseMemoryBytes(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : null;
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "max" || trimmed === "unlimited") return null;
  const match = /^(\d+)([kmgt]?)(i?b)?$/.exec(trimmed);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = match[2];
  const mult =
    unit === "k"
      ? 1024
      : unit === "m"
        ? 1024 ** 2
        : unit === "g"
          ? 1024 ** 3
          : unit === "t"
            ? 1024 ** 4
            : 1;
  return num * mult;
}

function readResourceConstraints() {
  const info = {
    enforced: !ALLOW_UNCONSTRAINED,
    availableParallelism: os.availableParallelism(),
    totalSystemMemMiB: Math.round(os.totalmem() / (1024 * 1024)),
    cpusAllowedList: null,
    hostCpuSet: [],
    cgroupPath: null,
    cgroupCpuMax: null,
    cgroupMemoryMax: null,
    hostMemoryMaxBytes: null,
    pgCpuset: PG_CPUSET,
    pgCpuSet: parseCpuList(PG_CPUSET),
    pgMemory: PG_MEMORY,
    pgMemoryBytes: parseMemoryBytes(PG_MEMORY),
    pgMemorySwapRaw: PG_MEMORY,
    pgMemorySwapBytes: parseMemoryBytes(PG_MEMORY),
    aggregateMemoryCeilingBytes: null,
  };
  try {
    const status = fs.readFileSync("/proc/self/status", "utf8");
    const match = /^Cpus_allowed_list:\s*(.+)$/m.exec(status);
    if (match?.[1]) {
      info.cpusAllowedList = match[1].trim();
      info.hostCpuSet = parseCpuList(info.cpusAllowedList);
    }
  } catch {
    // Non-Linux or unreadable /proc
  }
  try {
    const cgroupRaw = fs.readFileSync("/proc/self/cgroup", "utf8").trim();
    const v2Line = cgroupRaw
      .split("\n")
      .find((line) => line.startsWith("0::"));
    if (v2Line) {
      const rel = v2Line.slice(3).trim();
      info.cgroupPath = rel;
      const cgDir = path.join("/sys/fs/cgroup", rel);
      for (const [field, file] of [
        ["cgroupCpuMax", "cpu.max"],
        ["cgroupMemoryMax", "memory.max"],
      ]) {
        try {
          info[field] = fs.readFileSync(path.join(cgDir, file), "utf8").trim();
        } catch {
          // Optional controller file
        }
      }
      info.hostMemoryMaxBytes = parseMemoryBytes(info.cgroupMemoryMax);
    }
  } catch {
    // Optional cgroup v2 info
  }
  if (info.hostMemoryMaxBytes !== null && info.pgMemoryBytes !== null) {
    info.aggregateMemoryCeilingBytes =
      info.hostMemoryMaxBytes + info.pgMemoryBytes;
  }
  return info;
}

export function applyInspectedPgConstraints(constraints, pgHostConfig) {
  constraints.pgCpuset = String(pgHostConfig?.CpusetCpus ?? "");
  constraints.pgCpuSet = parseCpuList(constraints.pgCpuset);
  constraints.pgMemoryBytes =
    typeof pgHostConfig?.Memory === "number" &&
    Number.isSafeInteger(pgHostConfig.Memory) &&
    pgHostConfig.Memory > 0
      ? pgHostConfig.Memory
      : null;
  constraints.pgMemorySwapRaw =
    pgHostConfig?.MemorySwap === undefined ? null : pgHostConfig.MemorySwap;
  constraints.pgMemorySwapBytes =
    typeof pgHostConfig?.MemorySwap === "number" &&
    Number.isSafeInteger(pgHostConfig.MemorySwap)
      ? pgHostConfig.MemorySwap
      : null;
  constraints.aggregateMemoryCeilingBytes =
    constraints.hostMemoryMaxBytes !== null &&
    constraints.pgMemoryBytes !== null
      ? constraints.hostMemoryMaxBytes + constraints.pgMemoryBytes
      : null;
  return constraints;
}

export function assertEnforcedResourceConstraints(
  constraints,
  stageLabel,
  allowUnconstrained = ALLOW_UNCONSTRAINED,
) {
  if (allowUnconstrained) return;
  const cmdHint =
    "systemd-run --user --scope -p CPUQuota=200% -p MemoryMax=3G -- taskset -c 0,1 node tests/e2e/m3v2-day0-benchmark.mjs";
  const fail = (msg) => {
    throw new Error(
      `[day0-browser-bench] Resource ceiling violation (${stageLabel}): ${msg}. ` +
        `Run under enforced 2 vCPU / 4 GiB aggregate ceiling:\n  ${cmdHint}\n` +
        `(or pass --allow-unconstrained for ad-hoc unconstrained runs).`,
    );
  };

  if (constraints.hostCpuSet.length === 0 || constraints.hostCpuSet.length > 2) {
    fail(
      `host CPU set must be 1..2 cores (got cpusAllowedList=${String(constraints.cpusAllowedList)}, count=${constraints.hostCpuSet.length})`,
    );
  }
  if (constraints.pgCpuSet.length === 0 || constraints.pgCpuSet.length > 2) {
    fail(
      `Postgres CPU set must be 1..2 cores (got pgCpuset=${String(constraints.pgCpuset)})`,
    );
  }
  if (
    JSON.stringify(constraints.pgCpuSet) !==
    JSON.stringify(constraints.hostCpuSet)
  ) {
    fail(
      `Postgres CPU set [${constraints.pgCpuSet.join(",")}] must match host CPU set [${constraints.hostCpuSet.join(",")}] so aggregate CPUs <= 2`,
    );
  }
  if (constraints.cgroupCpuMax && !constraints.cgroupCpuMax.startsWith("max")) {
    const [quotaStr, periodStr] = constraints.cgroupCpuMax.split(/\s+/);
    const quota = Number(quotaStr);
    const period = Number(periodStr);
    if (Number.isFinite(quota) && Number.isFinite(period) && period > 0) {
      if (quota / period > 2.0001) {
        fail(
          `cgroup cpu.max exceeds 2 vCPU (${constraints.cgroupCpuMax})`,
        );
      }
    }
  }
  if (
    constraints.hostMemoryMaxBytes === null ||
    constraints.hostMemoryMaxBytes <= 0
  ) {
    fail(
      `host cgroup memory.max must be strictly bounded (got ${String(constraints.cgroupMemoryMax)})`,
    );
  }
  if (
    !Number.isSafeInteger(constraints.pgMemoryBytes) ||
    constraints.pgMemoryBytes <= 0
  ) {
    fail(
      `Postgres memory limit must be strictly bounded (got ${String(constraints.pgMemory)}, bytes=${String(constraints.pgMemoryBytes)})`,
    );
  }
  if (
    !Number.isSafeInteger(constraints.pgMemorySwapBytes) ||
    constraints.pgMemorySwapBytes <= 0 ||
    constraints.pgMemorySwapBytes !== constraints.pgMemoryBytes
  ) {
    fail(
      `Postgres memory-swap (raw=${String(constraints.pgMemorySwapRaw)}, parsed=${String(constraints.pgMemorySwapBytes)}) must be a positive integer equal to memory (${String(constraints.pgMemoryBytes)}) with zero swap escape`,
    );
  }
  const aggregateBytes =
    constraints.hostMemoryMaxBytes + constraints.pgMemoryBytes;
  if (aggregateBytes > MAX_AGGREGATE_MEMORY_BYTES) {
    fail(
      `aggregate memory ceiling host(${constraints.hostMemoryMaxBytes}) + pg(${constraints.pgMemoryBytes}) = ${aggregateBytes} B exceeds 4 GiB (${MAX_AGGREGATE_MEMORY_BYTES} B)`,
    );
  }
}

async function waitForPostgres(connectionString, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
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
      lastErr = err;
      await pool.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error(`Postgres not ready within ${timeoutMs}ms: ${String(lastErr)}`);
}

async function createRestrictedLoginUrl(baseUrl, roles) {
  const roleName = `bench_login_${crypto.randomBytes(6).toString("hex")}`;
  const password = crypto.randomBytes(16).toString("hex");
  const parsed = new URL(baseUrl);
  const dbName = parsed.pathname.replace(/^\//, "");
  const pool = createPgPool({ connectionString: baseUrl, max: 1 });
  try {
    await pool.query(
      `CREATE ROLE ${roleName} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS IN ROLE ${roles.join(", ")}`,
    );
    await pool.query(`GRANT CONNECT ON DATABASE ${dbName} TO ${roleName}`);
  } finally {
    await pool.end();
  }
  parsed.username = roleName;
  parsed.password = password;
  return parsed.toString();
}

async function main() {
  const staticDir = path.join(REPO_ROOT, "apps/web/dist");
  assert.ok(
    fs.existsSync(path.join(staticDir, "index.html")),
    "apps/web/dist/index.html missing — run `pnpm build` first",
  );

  const constraints = readResourceConstraints();
  assertEnforcedResourceConstraints(constraints, "pre-flight");

  // Block all non-localhost outbound HTTP at the Node/undici runtime layer
  let externalServerRequests = 0;
  let externalBrowserRequests = 0;
  const originalFetch = globalThis.fetch;
  const originalDispatcher = undiciRuntime.getGlobalDispatcher();

  const isLocalOrigin = (rawUrl) => {
    try {
      const u = new URL(String(rawUrl));
      return u.hostname === "127.0.0.1" || u.hostname === "localhost";
    } catch {
      return false;
    }
  };

  globalThis.fetch = async (...args) => {
    const target = typeof args[0] === "string" || args[0] instanceof URL
      ? args[0]
      : args[0]?.url;
    if (!isLocalOrigin(target)) {
      externalServerRequests += 1;
      throw new Error(`EXTERNAL_HTTP_FORBIDDEN: fetch(${String(target)})`);
    }
    return originalFetch(...args);
  };

  class BlockingUndiciDispatcher extends undiciRuntime.Dispatcher {
    dispatch(options, handler) {
      const origin = String(options?.origin ?? "");
      if (!isLocalOrigin(origin)) {
        externalServerRequests += 1;
        throw new Error(
          `EXTERNAL_HTTP_FORBIDDEN: undici(${origin}${String(options?.path ?? "")})`,
        );
      }
      return originalDispatcher.dispatch(options, handler);
    }
    async close() {}
    async destroy() {}
  }
  undiciRuntime.setGlobalDispatcher(new BlockingUndiciDispatcher());

  const throwingProvider = {
    async spot() {
      externalServerRequests += 1;
      throw new Error("EXTERNAL_FX_PROVIDER_FORBIDDEN");
    },
    async history() {
      externalServerRequests += 1;
      throw new Error("EXTERNAL_FX_PROVIDER_FORBIDDEN");
    },
  };

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tresorium-day0-bench-"));
  const csvPath = path.join(tempDir, "mbank-2025-3000.csv");
  const csvContent = buildYearly3000RowCsv();
  fs.writeFileSync(csvPath, csvContent, "utf8");

  let containerName = null;
  let adminPool = null;
  let app = null;
  let browser = null;
  const trackedPools = [];

  try {
    const pgPort = await findFreePort();
    const pgPass = crypto.randomBytes(16).toString("hex");
    containerName = `tresorium-bench-pg-${crypto.randomBytes(5).toString("hex")}`;
    const adminUrl = `postgresql://tresorium:${pgPass}@127.0.0.1:${pgPort}/tresorium`;

    const dockerArgs = [
      "run",
      "-d",
      "--rm",
      "--name",
      containerName,
      ...(PG_CPUSET ? ["--cpuset-cpus", PG_CPUSET] : []),
      ...(PG_MEMORY ? ["--memory", PG_MEMORY, "--memory-swap", PG_MEMORY] : []),
      "-e",
      "POSTGRES_USER=tresorium",
      "-e",
      `POSTGRES_PASSWORD=${pgPass}`,
      "-e",
      "POSTGRES_DB=tresorium",
      "-p",
      `127.0.0.1:${pgPort}:5432`,
      POSTGRES_IMAGE,
    ];
    await execFileAsync("docker", dockerArgs, { timeout: 60_000 });
    const inspectOut = await execFileAsync(
      "docker",
      [
        "inspect",
        "--format",
        "{{json .HostConfig}}",
        containerName,
      ],
      { timeout: 15_000 },
    );
    const pgHostConfig = JSON.parse(inspectOut.stdout.trim());
    applyInspectedPgConstraints(constraints, pgHostConfig);
    assertEnforcedResourceConstraints(constraints, "docker-inspect");
    await waitForPostgres(adminUrl);
    await migrate({ connectionString: adminUrl });

    const makePool = (url) => {
      const p = createPgPool({ connectionString: url, connectionTimeoutMillis: 5000 });
      p.on("error", () => {});
      trackedPools.push(p);
      return p;
    };

    adminPool = makePool(adminUrl);
    const authUrl = await createRestrictedLoginUrl(adminUrl, ["tresorium_auth"]);
    const bootstrapUrl = await createRestrictedLoginUrl(adminUrl, [
      "tresorium_bootstrap",
    ]);
    const auditUrl = await createRestrictedLoginUrl(adminUrl, ["tresorium_audit"]);
    const appUrl = await createRestrictedLoginUrl(adminUrl, ["tresorium_app"]);

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    const freePort = await findFreePort();
    const baseUrl = `http://localhost:${freePort}`;

    app = await buildServer({
      logger: false,
      staticDir,
      pool: makePool(appUrl),
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      fxOptions: {
        nbpProvider: throwingProvider,
        ecbProvider: throwingProvider,
      },
      authOptions: {
        baseURL: baseUrl,
        trustedOrigins: [baseUrl],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool: makePool(authUrl),
        bootstrapDb: makePool(bootstrapUrl),
        auditDb: makePool(auditUrl),
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });
    await app.listen({ host: "127.0.0.1", port: freePort });

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();

    const cspViolations = [];
    const consoleErrors = [];
    const pageErrors = [];
    let authenticated = false;

    await page.route("**/*", async (route) => {
      const reqUrl = route.request().url();
      if (
        reqUrl.startsWith(baseUrl) ||
        reqUrl.startsWith("data:") ||
        reqUrl.startsWith("blob:")
      ) {
        await route.continue();
      } else {
        externalBrowserRequests += 1;
        await route.abort("blockedbyclient");
      }
    });

    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        const loc = msg.location()?.url ?? "";
        if (/content security policy|csp|refused to/i.test(text)) {
          cspViolations.push(text);
        }
        const isPreAuthProbe =
          !authenticated &&
          /status of 401 \(Unauthorized\)/i.test(text) &&
          loc.endsWith("/api/me");
        if (!isPreAuthProbe) {
          consoleErrors.push(loc ? `${text} (${loc})` : text);
        }
      }
    });

    // 1. Sign up & onboard via real browser UI
    const email = `day0-bench-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `Bench!-${crypto.randomBytes(6).toString("hex")}`;
    await page.goto(baseUrl);
    await page.getByTestId("tab-signup").click();
    await page.getByTestId("signup-name").fill("Day0 Bench");
    await page.getByTestId("signup-email").fill(email);
    await page.getByTestId("signup-password").fill(password);
    await page.getByTestId("signup-submit").click();
    await page.getByTestId("onboarding-form").waitFor({ state: "visible" });
    await page.getByTestId("onboarding-submit").click();
    await page.getByTestId("dashboard-view").waitFor({ state: "visible" });
    authenticated = true;

    // 2. Enable country_packs + data_health (PL / PLN) and create PLN checking account
    await page.evaluate(async () => {
      const csrfRes = await fetch("/api/security/csrf", {
        credentials: "include",
      });
      const { csrfToken } = await csrfRes.json();

      const putPrefs = await fetch("/api/v1/preferences", {
        method: "PUT",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": `bench-prefs-${crypto.randomUUID()}`,
        },
        body: JSON.stringify({
          locale: "en",
          country: "PL",
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
          enabledModules: ["country_packs", "data_health"],
          onboardingCompleted: true,
        }),
      });
      if (!putPrefs.ok) {
        throw new Error(`PUT /api/v1/preferences failed: ${putPrefs.status}`);
      }

      const accRes = await fetch("/api/v1/accounts", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": `bench-acc-${crypto.randomUUID()}`,
        },
        body: JSON.stringify({
          name: "mBank eKonto Bench",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "0",
          openingBalanceOn: "2025-01-01",
          openingState: "unknown",
        }),
      });
      if (!accRes.ok) {
        throw new Error(`POST /api/v1/accounts failed: ${accRes.status}`);
      }
    });

    // 3. Snapshot PostgreSQL tuple-insert & table counts BEFORE Trial 1
    await adminPool.query("SELECT pg_stat_clear_snapshot()");
    const beforeStatsRes = await adminPool.query(
      `SELECT
         pg_stat_get_tuples_inserted('public.transactions'::regclass)::bigint::text AS tx_tup_ins,
         (SELECT COUNT(*)::int FROM public.transactions) AS tx_count,
         (SELECT COUNT(*)::int FROM public.import_batches WHERE status = 'committed') AS committed_batches`,
    );
    const tuplesInsertedBefore = BigInt(beforeStatsRes.rows[0]?.tx_tup_ins ?? "0");
    assert.equal(
      Number(beforeStatsRes.rows[0]?.tx_count ?? -1),
      0,
      "Pre-trial public.transactions count must be 0",
    );
    assert.equal(
      Number(beforeStatsRes.rows[0]?.committed_batches ?? -1),
      0,
      "Pre-trial committed import_batches count must be 0",
    );

    // 4. Execute 10 real-browser end-to-end dry-run trials
    //    (fileInput.setInputFiles -> HTTP /api/v1/imports/preview -> Sankey SVG visible + painted)
    const trialsMs = [];
    for (let i = 0; i < TRIALS; i += 1) {
      await page.goto(`${baseUrl}/import`, { waitUntil: "networkidle" });
      await page.getByTestId("import-view").waitFor({ state: "visible" });
      await page.getByTestId("import-file-input").waitFor({ state: "visible" });
      assert.equal(
        await page.getByTestId("import-dryrun-sankey-svg").count(),
        0,
        `Trial ${i + 1}: Sankey SVG must not exist prior to upload`,
      );

      const t0 = performance.now();
      await page.getByTestId("import-file-input").setInputFiles(csvPath);
      await page.getByTestId("import-preview-button").click();
      await page
        .getByTestId("import-dryrun-sankey-svg")
        .waitFor({ state: "visible", timeout: 30_000 });
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      const elapsedMs = performance.now() - t0;
      trialsMs.push(elapsedMs);

      // Verify exact 3,000-row dataset match counts & painted SVG geometry on every trial
      const badgeText = await page.getByTestId("import-dryrun-badge").innerText();
      assert.match(badgeText, /Dry-run preview/i);
      const merchantText = await page
        .getByTestId("import-dryrun-merchants")
        .innerText();
      assert.match(merchantText, /842 of 1126/);
      assert.match(merchantText, /284 to review/);

      const svgBox = await page
        .getByTestId("import-dryrun-sankey-svg")
        .boundingBox();
      assert.ok(
        svgBox && svgBox.width > 100 && svgBox.height > 80,
        `Trial ${i + 1}: Sankey SVG must have painted bounding box`,
      );
      const svgPrimitives = await page
        .locator('[data-testid="import-dryrun-sankey-svg"] path, [data-testid="import-dryrun-sankey-svg"] rect')
        .count();
      assert.ok(
        svgPrimitives > 4,
        `Trial ${i + 1}: Sankey SVG must render flow geometry (got ${svgPrimitives})`,
      );
    }

    // 5. Close browser & app pools first so PostgreSQL flushes ALL backend stats to shared memory,
    //    then verify ZERO rows were EVER inserted into public.transactions across all 10 trials!
    await browser?.close().catch(() => undefined);
    browser = null;
    await app?.close().catch(() => undefined);
    app = null;
    const nonAdminPools = trackedPools.filter((p) => p !== adminPool);
    await Promise.all(nonAdminPools.map((p) => p.end().catch(() => undefined)));
    trackedPools.splice(0, trackedPools.length, adminPool);

    await adminPool.query("SELECT pg_stat_clear_snapshot()");
    const afterStatsRes = await adminPool.query(
      `SELECT
         pg_stat_get_tuples_inserted('public.transactions'::regclass)::bigint::text AS tx_tup_ins,
         (SELECT COUNT(*)::int FROM public.transactions) AS tx_count,
         (SELECT COUNT(*)::int FROM public.import_batches WHERE status = 'committed') AS committed_batches`,
    );
    const tuplesInsertedAfter = BigInt(afterStatsRes.rows[0]?.tx_tup_ins ?? "-1");
    const deltaTuplesInserted = tuplesInsertedAfter - tuplesInsertedBefore;
    const committedTxCount = Number(afterStatsRes.rows[0]?.tx_count ?? -1);
    const committedBatchCount = Number(
      afterStatsRes.rows[0]?.committed_batches ?? -1,
    );
    assert.equal(
      deltaTuplesInserted,
      0n,
      `Dry-run browser benchmark must insert 0 tuples into public.transactions (deltaTuplesInserted=${deltaTuplesInserted.toString()})`,
    );
    assert.equal(
      committedTxCount,
      0,
      `Dry-run browser benchmark must write 0 rows to public.transactions (found ${committedTxCount})`,
    );
    assert.equal(
      committedBatchCount,
      0,
      `Dry-run browser benchmark must commit 0 import_batches (found ${committedBatchCount})`,
    );
    assert.equal(
      externalServerRequests,
      0,
      `Expected 0 external server HTTP calls (got ${externalServerRequests})`,
    );
    assert.equal(
      externalBrowserRequests,
      0,
      `Expected 0 external browser HTTP calls (got ${externalBrowserRequests})`,
    );
    assert.deepEqual(cspViolations, [], `CSP violations: ${cspViolations.join("; ")}`);
    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join("; ")}`);
    assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join("; ")}`);

    const sorted = [...trialsMs].sort((a, b) => a - b);
    const result = {
      trials: TRIALS,
      dataset: {
        parser: "pl-mbank",
        totalRows: 3_000,
        qualifiedExpenses: 1_126,
        matchedMerchants: 842,
        unmatchedMerchants: 284,
        csvBytes: Buffer.byteLength(csvContent, "utf8"),
      },
      timingsMs: {
        raw: trialsMs.map((v) => Number(v.toFixed(1))),
        min: Number(sorted[0].toFixed(1)),
        median: Number(median(sorted).toFixed(1)),
        p95: Number(percentile(sorted, 95).toFixed(1)),
        max: Number(sorted[sorted.length - 1].toFixed(1)),
      },
      committedTransactionsInDb: committedTxCount,
      committedImportBatchesInDb: committedBatchCount,
      tuplesInsertedBefore: tuplesInsertedBefore.toString(),
      tuplesInsertedAfter: tuplesInsertedAfter.toString(),
      deltaTuplesInserted: deltaTuplesInserted.toString(),
      externalServerRequests,
      externalBrowserRequests,
      constraints,
    };

    console.log(
      `[day0-browser-bench] ${TRIALS} trials: min=${result.timingsMs.min}ms median=${result.timingsMs.median}ms p95=${result.timingsMs.p95}ms max=${result.timingsMs.max}ms | dbTx=${committedTxCount} | committedBatches=${committedBatchCount} | deltaTuplesInserted=${deltaTuplesInserted.toString()} | extHttp=0 | cpus=${constraints.cpusAllowedList ?? constraints.availableParallelism} | pgCpus=${constraints.pgCpuset} | hostMem=${constraints.hostMemoryMaxBytes ?? "n/a"} | pgMem=${constraints.pgMemoryBytes ?? "n/a"} | pgSwap=${constraints.pgMemorySwapBytes ?? "n/a"} | aggMem=${constraints.aggregateMemoryCeilingBytes ?? "n/a"} | enforced=${constraints.enforced}`,
    );
    console.log(JSON.stringify(result, null, 2));
  } finally {
    undiciRuntime.setGlobalDispatcher(originalDispatcher);
    globalThis.fetch = originalFetch;
    await browser?.close().catch(() => undefined);
    await app?.close().catch(() => undefined);
    await Promise.all(trackedPools.map((p) => p.end().catch(() => undefined)));
    if (containerName) {
      await execFileAsync("docker", ["rm", "-f", "-v", containerName], {
        timeout: 30_000,
      }).catch(() => undefined);
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

const isDirectRun =
  typeof process.argv[1] === "string" &&
  fs.realpathSync(path.resolve(process.argv[1])) ===
    fs.realpathSync(fileURLToPath(import.meta.url));
if (isDirectRun) {
  await main();
}
