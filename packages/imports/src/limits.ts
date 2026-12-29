import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DomainError, ValidationError } from "@tresorium/core";

/** Maximum raw/compressed uploaded file size: 10 MiB. */
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

/** Maximum tabular row count across CSV and XLSX imports. */
export const MAX_IMPORT_ROWS = 100_000;

/** Maximum tabular column count across CSV and XLSX imports. */
export const MAX_IMPORT_COLS = 100;

/** Maximum total decompressed bytes across all entries in a ZIP/XLSX archive: 50 MiB. */
export const MAX_DECOMPRESSED_BYTES = 50 * 1024 * 1024;

/** Maximum number of entries allowed inside a ZIP/XLSX archive. */
export const MAX_ZIP_ENTRIES = 1_000;

/** Hard wall-clock timeout for an isolated parser subprocess: 10 seconds. */
export const PARSE_TIMEOUT_MS = 10_000;

/** Hard V8 heap limit for the isolated parser subprocess: 256 MiB. */
export const WORKER_MAX_OLD_SPACE_MB = 256;

/** Maximum XML element nesting depth (also shared with M1-15 XML parsers). */
export const MAX_XML_DEPTH = 32;

/** Maximum single CSV record length in characters (1 MiB). */
export const MAX_CSV_RECORD_SIZE = 1024 * 1024;

/** Maximum serialized result envelope accepted from an isolated worker: 128 MiB. */
export const MAX_WORKER_RESULT_BYTES = 128 * 1024 * 1024;

/** Maximum rolling tail stderr bytes retained from an isolated worker: 16 KiB. */
const MAX_WORKER_STDERR_TAIL_BYTES = 16 * 1024;
const WORKER_OOM_RE = /heap out of memory|Allocation failed|Reached heap limit/i;

const BIGINT_TAG = "__tresorium_bigint__";
const STRICT_INT_RE = /^-?\d+$/;

export class ImportValidationError extends ValidationError {
  constructor(
    message: string,
    options: { code?: string; details?: unknown; cause?: unknown } = {},
  ) {
    super(message, {
      code: options.code ?? "IMPORT_VALIDATION_ERROR",
      details: options.details,
      cause: options.cause,
    });
  }
}

export class ImportLimitError extends DomainError {
  constructor(
    message: string,
    options: {
      statusCode?: number;
      code: string;
      details?: unknown;
      cause?: unknown;
    },
  ) {
    super(message, {
      statusCode: options.statusCode ?? 422,
      code: options.code,
      details: options.details,
      cause: options.cause,
    });
  }
}

export function assertImportSize(
  bytes: Uint8Array,
  maxBytes: number = MAX_IMPORT_BYTES,
): void {
  if (!(bytes instanceof Uint8Array)) {
    throw new ImportValidationError("Import input must be a Uint8Array", {
      code: "IMPORT_INVALID_INPUT",
    });
  }
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new ImportValidationError("maxBytes must be a positive integer", {
      code: "IMPORT_INVALID_LIMIT",
    });
  }
  if (bytes.byteLength > maxBytes) {
    throw new ImportLimitError(
      `Import file size (${bytes.byteLength} bytes) exceeds maximum allowed limit of ${maxBytes} bytes`,
      {
        statusCode: 413,
        code: "IMPORT_FILE_TOO_LARGE",
        details: {
          byteLength: bytes.byteLength,
          maxBytes,
        },
      },
    );
  }
}

export function assertGridBounds(
  rows: number,
  cols: number,
  limits?: { readonly maxRows?: number; readonly maxCols?: number },
): void {
  const maxRows = limits?.maxRows ?? MAX_IMPORT_ROWS;
  const maxCols = limits?.maxCols ?? MAX_IMPORT_COLS;
  if (rows > maxRows) {
    throw new ImportLimitError(
      `Import row count (${rows}) exceeds maximum allowed limit of ${maxRows}`,
      {
        statusCode: 422,
        code: "IMPORT_TOO_MANY_ROWS",
        details: { rows, maxRows },
      },
    );
  }
  if (cols > maxCols) {
    throw new ImportLimitError(
      `Import column count (${cols}) exceeds maximum allowed limit of ${maxCols}`,
      {
        statusCode: 422,
        code: "IMPORT_TOO_MANY_COLS",
        details: { cols, maxCols },
      },
    );
  }
}

/**
 * Validates a ZIP entry path against directory traversal, absolute paths,
 * drive prefixes, backslashes, NUL/control bytes, and empty/dot segments.
 */
export function assertSafeZipEntryPath(
  filename: string,
  rawFilename?: Uint8Array,
): string {
  if (rawFilename) {
    for (let i = 0; i < rawFilename.length; i += 1) {
      if (rawFilename[i] === 0x00) {
        throw new ImportValidationError(
          "ZIP entry filename contains a NUL byte",
          { code: "IMPORT_ZIP_PATH_TRAVERSAL" },
        );
      }
    }
  }
  if (typeof filename !== "string" || filename.length === 0) {
    throw new ImportValidationError("ZIP entry filename must be non-empty", {
      code: "IMPORT_ZIP_PATH_TRAVERSAL",
    });
  }
  for (let i = 0; i < filename.length; i += 1) {
    const code = filename.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new ImportValidationError(
        "ZIP entry filename contains control characters",
        { code: "IMPORT_ZIP_PATH_TRAVERSAL" },
      );
    }
  }
  if (
    filename.startsWith("/") ||
    filename.includes("\\") ||
    /^[A-Za-z]:/.test(filename)
  ) {
    throw new ImportValidationError(
      `Unsafe ZIP entry path: "${filename}"`,
      { code: "IMPORT_ZIP_PATH_TRAVERSAL", details: { filename } },
    );
  }

  const trimmed = filename.endsWith("/") ? filename.slice(0, -1) : filename;
  if (trimmed.length === 0) {
    throw new ImportValidationError(
      `Unsafe ZIP entry path: "${filename}"`,
      { code: "IMPORT_ZIP_PATH_TRAVERSAL", details: { filename } },
    );
  }

  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new ImportValidationError(
        `Unsafe ZIP entry path segment in "${filename}"`,
        { code: "IMPORT_ZIP_PATH_TRAVERSAL", details: { filename } },
      );
    }
  }

  return filename;
}

export interface IsolatedParserRequest<TMeta = unknown> {
  readonly moduleUrl: string;
  readonly exportName: string;
  readonly bytes: Uint8Array;
  readonly meta?: TMeta;
  readonly maxInputBytes?: number;
  readonly timeoutMs?: number;
  readonly maxOldSpaceMb?: number;
  readonly extraReadRoots?: readonly string[];
}

interface SerializedWorkerError {
  readonly kind: "ImportLimitError" | "ImportValidationError" | "ValidationError" | "DomainError" | "Error";
  readonly name: string;
  readonly code: string;
  readonly statusCode: number;
  readonly message: string;
  readonly details?: unknown;
}

type WorkerEnvelope =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: SerializedWorkerError };

function findNearestPackageRoot(startDir: string): string | null {
  let current = startDir;
  while (true) {
    if (existsSync(path.join(current, "package.json"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function collectNodeModulesAncestors(startDir: string, into: Set<string>): void {
  let current = startDir;
  while (true) {
    const candidate = path.join(current, "node_modules");
    if (existsSync(candidate)) {
      into.add(safeRealpath(candidate));
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
}

/**
 * Computes the minimal set of read-only filesystem roots required by the
 * isolated Node `--permission` child process so it can load the parser module
 * and its npm/workspace dependencies without ever accessing `/etc`, `$HOME`,
 * `.env`, or runtime document storage.
 */
function resolveSandboxPaths(
  moduleUrl: string,
  extraReadRoots?: readonly string[],
): { readonly cwd: string; readonly readRoots: readonly string[] } {
  const limitsFile = safeRealpath(fileURLToPath(import.meta.url));
  const importsPkgRoot =
    findNearestPackageRoot(path.dirname(limitsFile)) ?? path.dirname(limitsFile);

  const moduleFile = safeRealpath(fileURLToPath(moduleUrl));
  const moduleDir = path.dirname(moduleFile);
  const modulePkgRoot = findNearestPackageRoot(moduleDir);

  const roots = new Set<string>();
  roots.add(safeRealpath(importsPkgRoot));
  roots.add(modulePkgRoot ? safeRealpath(modulePkgRoot) : moduleDir);

  collectNodeModulesAncestors(importsPkgRoot, roots);
  if (modulePkgRoot) {
    collectNodeModulesAncestors(modulePkgRoot, roots);
  }

  try {
    const coreEntry = safeRealpath(
      fileURLToPath(import.meta.resolve("@tresorium/core")),
    );
    const coreRoot = findNearestPackageRoot(path.dirname(coreEntry));
    if (coreRoot) {
      roots.add(safeRealpath(coreRoot));
      collectNodeModulesAncestors(coreRoot, roots);
    }
  } catch {
    // If @tresorium/core resolves inside node_modules, it is already covered above.
  }

  if (extraReadRoots) {
    for (const root of extraReadRoots) {
      if (typeof root === "string" && root.length > 0) {
        roots.add(safeRealpath(root));
      }
    }
  }

  return {
    cwd: safeRealpath(importsPkgRoot),
    readRoots: [...roots],
  };
}

function serializeForWorker(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) => {
    if (typeof val === "bigint") {
      return { [BIGINT_TAG]: val.toString(10) };
    }
    return val;
  });
}

function deserializeFromWorker(text: string): unknown {
  return JSON.parse(text, (_key, val: unknown) => {
    if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      const keys = Object.keys(val as Record<string, unknown>);
      if (keys.length === 1 && keys[0] === BIGINT_TAG) {
        const raw = (val as Record<string, unknown>)[BIGINT_TAG];
        if (typeof raw === "string" && STRICT_INT_RE.test(raw)) {
          return BigInt(raw);
        }
      }
    }
    return val;
  });
}

function reconstructWorkerError(err: SerializedWorkerError): Error {
  if (err.kind === "ImportLimitError") {
    return new ImportLimitError(err.message, {
      statusCode: err.statusCode,
      code: err.code,
      details: err.details,
    });
  }
  if (err.kind === "ImportValidationError") {
    return new ImportValidationError(err.message, {
      code: err.code,
      details: err.details,
    });
  }
  if (err.kind === "ValidationError") {
    return new ValidationError(err.message, {
      code: err.code,
      details: err.details,
    });
  }
  if (err.kind === "DomainError") {
    return new DomainError(err.message, {
      statusCode: err.statusCode,
      code: err.code,
      details: err.details,
    });
  }
  return new ImportValidationError(err.message, {
    code: err.code || "IMPORT_WORKER_ERROR",
    details: err.details,
  });
}

/**
 * Self-contained ESM bootstrap executed inside the isolated Node child process.
 * Reads `[4-byte uint32 BE headerLen][UTF-8 JSON header][raw payload bytes]` from stdin,
 * dynamically imports the target parser module, and writes the structured JSON result
 * envelope to dedicated file descriptor 3.
 */
const WORKER_BOOTSTRAP_SOURCE = `
import fs from "node:fs";
import { registerHooks } from "node:module";

const BIGINT_TAG = ${JSON.stringify(BIGINT_TAG)};
const STRICT_INT_RE = /^-?\\d+$/;
const MAX_HEADER_BYTES = 1024 * 1024;

// Defense-in-depth on top of Node --permission (no --allow-net):
// neutralize global network APIs inside the parser worker.
const denyNetwork = () => {
  const err = new Error("Network access is forbidden inside isolated import parser");
  err.code = "ERR_ACCESS_DENIED";
  throw err;
};
for (const name of ["fetch", "WebSocket", "EventSource"]) {
  if (name in globalThis) {
    try {
      Object.defineProperty(globalThis, name, {
        value: denyNetwork,
        writable: false,
        configurable: false,
      });
    } catch {}
  }
}

function serialize(value) {
  return JSON.stringify(value, (_key, val) => {
    if (typeof val === "bigint") {
      return { [BIGINT_TAG]: val.toString(10) };
    }
    return val;
  });
}

function deserialize(text) {
  return JSON.parse(text, (_key, val) => {
    if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      const keys = Object.keys(val);
      if (keys.length === 1 && keys[0] === BIGINT_TAG) {
        const raw = val[BIGINT_TAG];
        if (typeof raw === "string" && STRICT_INT_RE.test(raw)) {
          return BigInt(raw);
        }
      }
    }
    return val;
  });
}

function writeEnvelope(envelope) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(null, { fd: 3 });
    out.once("error", reject);
    out.once("finish", resolve);
    out.end(Buffer.from(serialize(envelope), "utf8"));
  });
}

async function readFramedStdin() {
  const chunks = [];
  let total = 0;
  let declaredLimit = MAX_HEADER_BYTES + ${MAX_IMPORT_BYTES} + 4;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > declaredLimit) {
      const err = new Error("Worker input exceeded maximum allowed size");
      err.code = "IMPORT_FILE_TOO_LARGE";
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const all = Buffer.concat(chunks, total);
  if (all.byteLength < 4) {
    throw new Error("Truncated worker request header");
  }
  const headerLen = all.readUInt32BE(0);
  if (headerLen === 0 || headerLen > MAX_HEADER_BYTES || 4 + headerLen > all.byteLength) {
    throw new Error("Invalid worker request header length");
  }
  const headerText = all.subarray(4, 4 + headerLen).toString("utf8");
  const header = deserialize(headerText);
  const payload = new Uint8Array(
    all.buffer,
    all.byteOffset + 4 + headerLen,
    all.byteLength - 4 - headerLen,
  );
  if (typeof header.maxInputBytes === "number" && payload.byteLength > header.maxInputBytes) {
    const err = new Error("Import file exceeds maximum allowed size");
    err.code = "IMPORT_FILE_TOO_LARGE";
    err.statusCode = 413;
    throw err;
  }
  return { header, payload };
}

function serializeError(err) {
  const obj = err && typeof err === "object" ? err : {};
  const name = typeof obj.name === "string" ? obj.name : "Error";
  const code = typeof obj.code === "string" ? obj.code : "IMPORT_WORKER_ERROR";
  const statusCode = typeof obj.statusCode === "number" ? obj.statusCode : 422;
  const message = typeof obj.message === "string" ? obj.message : String(err);
  let kind = "Error";
  if (name === "ImportLimitError") kind = "ImportLimitError";
  else if (name === "ImportValidationError") kind = "ImportValidationError";
  else if (name === "ValidationError") kind = "ValidationError";
  else if (typeof obj.statusCode === "number" && typeof obj.code === "string") kind = "DomainError";
  return {
    kind,
    name,
    code,
    statusCode,
    message,
    ...(obj.details !== undefined ? { details: obj.details } : {}),
  };
}

try {
  const { header, payload } = await readFramedStdin();
  if (typeof header.moduleUrl === "string" && header.moduleUrl.endsWith(".ts")) {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        try {
          return nextResolve(specifier, context);
        } catch (err) {
          if (
            specifier.endsWith(".js") &&
            typeof context.parentURL === "string" &&
            context.parentURL.endsWith(".ts")
          ) {
            return nextResolve(specifier.slice(0, -3) + ".ts", context);
          }
          throw err;
        }
      },
    });
  }
  const mod = await import(header.moduleUrl);
  const fn = mod[header.exportName];
  if (typeof fn !== "function") {
    throw new Error("Isolated parser export not found: " + String(header.exportName));
  }
  const value = await fn(payload, header.meta);
  await writeEnvelope({ ok: true, value });
  process.exit(0);
} catch (err) {
  try {
    await writeEnvelope({ ok: false, error: serializeError(err) });
  } catch {}
  process.exit(1);
}
`;

/**
 * Executes an untrusted-input parser function inside a short-lived isolated
 * Node.js child process hardened with:
 * - `--permission` with minimal read-only roots (no `--allow-net`, no `--allow-fs-write`,
 *   no `--allow-child-process`, no `--allow-worker`, no `--allow-addons`, no `--allow-ffi`)
 * - `--max-old-space-size=256` (256 MiB V8 heap limit)
 * - `--disallow-code-generation-from-strings`
 * - Sanitized environment (`TZ=UTC` only — zero secrets inherited)
 * - Hard wall-clock `SIGKILL` timeout (default 10 s)
 */
export async function runIsolatedParser<TMeta, TResult>(
  request: IsolatedParserRequest<TMeta>,
): Promise<TResult> {
  const maxInputBytes = request.maxInputBytes ?? MAX_IMPORT_BYTES;
  const timeoutMs = request.timeoutMs ?? PARSE_TIMEOUT_MS;
  const maxOldSpaceMb = request.maxOldSpaceMb ?? WORKER_MAX_OLD_SPACE_MB;

  if (!Number.isInteger(maxInputBytes) || maxInputBytes <= 0 || maxInputBytes > MAX_IMPORT_BYTES) {
    throw new ImportValidationError(
      `maxInputBytes must be an integer between 1 and ${MAX_IMPORT_BYTES}`,
      { code: "IMPORT_INVALID_LIMIT" },
    );
  }
  assertImportSize(request.bytes, maxInputBytes);

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > PARSE_TIMEOUT_MS) {
    throw new ImportValidationError(
      `timeoutMs must be between 1 and ${PARSE_TIMEOUT_MS}`,
      { code: "IMPORT_INVALID_LIMIT" },
    );
  }
  if (!Number.isInteger(maxOldSpaceMb) || maxOldSpaceMb < 16 || maxOldSpaceMb > WORKER_MAX_OLD_SPACE_MB) {
    throw new ImportValidationError(
      `maxOldSpaceMb must be an integer between 16 and ${WORKER_MAX_OLD_SPACE_MB}`,
      { code: "IMPORT_INVALID_LIMIT" },
    );
  }

  const { cwd, readRoots } = resolveSandboxPaths(
    request.moduleUrl,
    request.extraReadRoots,
  );

  const nodeArgs: string[] = [
    "--permission",
    ...readRoots.map((root) => `--allow-fs-read=${root}`),
    `--max-old-space-size=${maxOldSpaceMb}`,
    "--disallow-code-generation-from-strings",
  ];
  if (request.moduleUrl.endsWith(".ts")) {
    nodeArgs.push("--conditions=@tresorium/source");
  }
  nodeArgs.push("--input-type=module", "-e", WORKER_BOOTSTRAP_SOURCE);

  const headerBuf = Buffer.from(
    serializeForWorker({
      moduleUrl: request.moduleUrl,
      exportName: request.exportName,
      meta: request.meta,
      maxInputBytes,
    }),
    "utf8",
  );
  const lengthPrefix = Buffer.allocUnsafe(4);
  lengthPrefix.writeUInt32BE(headerBuf.byteLength, 0);

  return new Promise<TResult>((resolve, reject) => {
    const child = spawn(process.execPath, nodeArgs, {
      cwd,
      env: { TZ: "UTC" },
      stdio: ["pipe", "ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const fd3 = child.stdio[3];
    if (!fd3 || !("on" in fd3) || !child.stdin || !child.stderr) {
      child.kill("SIGKILL");
      reject(
        new ImportLimitError("Failed to initialize isolated parser IPC pipes", {
          statusCode: 500,
          code: "IMPORT_WORKER_FAILED",
        }),
      );
      return;
    }

    let settled = false;
    let timedOut = false;
    let resultOverflow = false;
    const resultChunks: Buffer[] = [];
    let resultBytes = 0;
    const stderrTailChunks: Buffer[] = [];
    let stderrTailBytes = 0;
    let sawWorkerOom = false;
    let stderrOomOverlap = "";

    const finishReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const finishResolve = (val: TResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Child may already have exited.
      }
      finishReject(
        new ImportLimitError(
          `Import parser exceeded wall-clock timeout of ${timeoutMs} ms`,
          {
            statusCode: 408,
            code: "IMPORT_TIMEOUT",
            details: { timeoutMs },
          },
        ),
      );
    }, timeoutMs);
    timer.unref();

    fd3.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      resultBytes += buf.byteLength;
      if (resultBytes > MAX_WORKER_RESULT_BYTES) {
        resultOverflow = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        return;
      }
      resultChunks.push(buf);
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.byteLength === 0) return;

      // Incremental OOM detection across arbitrary chunk boundaries, regardless of prior stderr volume.
      if (!sawWorkerOom) {
        const text = buf.toString("utf8");
        const window = stderrOomOverlap + text;
        if (WORKER_OOM_RE.test(window)) {
          sawWorkerOom = true;
          stderrOomOverlap = "";
        } else {
          stderrOomOverlap = window.slice(-256);
        }
      }

      // Rolling 16 KiB tail buffer so final crash diagnostics are never truncated by earlier output.
      if (buf.byteLength >= MAX_WORKER_STDERR_TAIL_BYTES) {
        stderrTailChunks.length = 0;
        stderrTailChunks.push(
          buf.subarray(buf.byteLength - MAX_WORKER_STDERR_TAIL_BYTES),
        );
        stderrTailBytes = MAX_WORKER_STDERR_TAIL_BYTES;
        return;
      }

      stderrTailChunks.push(buf);
      stderrTailBytes += buf.byteLength;
      while (stderrTailBytes > MAX_WORKER_STDERR_TAIL_BYTES && stderrTailChunks.length > 0) {
        const excess = stderrTailBytes - MAX_WORKER_STDERR_TAIL_BYTES;
        const head = stderrTailChunks[0]!;
        if (head.byteLength <= excess) {
          stderrTailChunks.shift();
          stderrTailBytes -= head.byteLength;
        } else {
          stderrTailChunks[0] = head.subarray(excess);
          stderrTailBytes -= excess;
        }
      }
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE when child exits early after rejecting malformed input.
    });

    child.on("error", (err) => {
      finishReject(
        new ImportLimitError("Failed to spawn isolated import parser process", {
          statusCode: 500,
          code: "IMPORT_WORKER_SPAWN_FAILED",
          cause: err,
        }),
      );
    });

    child.on("close", (exitCode, signal) => {
      if (timedOut) {
        return;
      }
      if (resultOverflow) {
        finishReject(
          new ImportLimitError(
            "Isolated import parser output exceeded maximum allowed size",
            {
              statusCode: 413,
              code: "IMPORT_RESULT_TOO_LARGE",
              details: { maxResultBytes: MAX_WORKER_RESULT_BYTES },
            },
          ),
        );
        return;
      }

      if (resultBytes > 0) {
        try {
          const text = Buffer.concat(resultChunks, resultBytes).toString("utf8");
          const envelope = deserializeFromWorker(text) as WorkerEnvelope;
          if (envelope && typeof envelope === "object" && "ok" in envelope) {
            if (envelope.ok) {
              finishResolve(envelope.value as TResult);
              return;
            }
            finishReject(reconstructWorkerError(envelope.error));
            return;
          }
        } catch (parseErr) {
          finishReject(
            new ImportLimitError(
              "Isolated import parser returned unreadable result envelope",
              {
                statusCode: 422,
                code: "IMPORT_WORKER_FAILED",
                cause: parseErr,
              },
            ),
          );
          return;
        }
      }

      const stderrText =
        stderrTailBytes > 0
          ? Buffer.concat(stderrTailChunks, stderrTailBytes).toString("utf8")
          : "";
      if (sawWorkerOom || WORKER_OOM_RE.test(stderrText)) {
        finishReject(
          new ImportLimitError(
            `Import parser exceeded ${maxOldSpaceMb} MiB memory limit`,
            {
              statusCode: 413,
              code: "IMPORT_MEMORY_LIMIT_EXCEEDED",
              details: { maxOldSpaceMb },
            },
          ),
        );
        return;
      }

      finishReject(
        new ImportLimitError("Isolated import parser exited unexpectedly", {
          statusCode: 422,
          code: "IMPORT_WORKER_FAILED",
          details: { exitCode, signal },
        }),
      );
    });

    child.stdin.write(lengthPrefix);
    child.stdin.write(headerBuf);
    child.stdin.end(request.bytes);
  });
}
