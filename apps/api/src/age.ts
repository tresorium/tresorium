import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DomainError, ValidationError } from "@tresorium/core";

export const AGE_PINNED_VERSION = "v1.4.0" as const;
export const AGE_RELEASE_URL =
  "https://github.com/FiloSottile/age/releases/tag/v1.4.0" as const;
export const AGE_MANUAL_URL =
  "https://github.com/FiloSottile/age/blob/main/doc/age.1.ronn" as const;
export const AGE_ADVISORIES_URL =
  "https://github.com/FiloSottile/age/security/advisories" as const;
export const AGE_LINUX_AMD64_SHA256 =
  "63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd" as const;
export const AGE_LINUX_ARM64_SHA256 =
  "2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436" as const;
export const AGE_LINUX_AMD64_PROOF_SHA256 =
  "ceca6514c1e74e3e17de97e17736b0b1cfc59deab9a11bb9ac12ef4b2477f865" as const;
export const AGE_LINUX_ARM64_PROOF_SHA256 =
  "a44288eeefa0fa2a03dcd2bab72ad44224964c9511aabbe02c56f64fce43df2e" as const;
export const AGE_LINUX_AMD64_BIN_SHA256 =
  "6626cb0c408c915ed7a0142e07a372407b7026acc851ae9850bdfed17f5707af" as const;
export const AGE_LINUX_ARM64_BIN_SHA256 =
  "e4421cf4609c8a83ed592883e4db33e52749652dd112278acadd86af89cbebec" as const;

export const PINNED_AGE_BINARY_SHA256S: ReadonlySet<string> = new Set([
  AGE_LINUX_AMD64_BIN_SHA256,
  AGE_LINUX_ARM64_BIN_SHA256,
]);

const PRODUCTION_FIXED_AGE_PATH = "/usr/local/bin/age" as const;
const verifiedBinaryCache = new Map<
  string,
  { readonly fingerprint: string; readonly sha256: string }
>();

const DEFAULT_AGE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_AGE_OUTPUT_BYTES = 64 * 1024 * 1024; // 64 MiB

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_CHARSET_MAP = new Map<string, number>(
  BECH32_CHARSET.split("").map((ch, idx) => [ch, idx]),
);
const BECH32_GENERATORS = [
  0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3,
] as const;

export interface ValidatedAgeRecipient {
  readonly kind: "pq" | "x25519";
  readonly recipient: string;
}

export interface AgeEncryptOptions {
  readonly ageBinaryPath?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

function bech32Polymod(values: readonly number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i += 1) {
      if ((top >>> i) & 1) {
        chk ^= BECH32_GENERATORS[i]!;
      }
    }
  }
  return chk >>> 0;
}

function bech32HrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i += 1) {
    out.push(hrp.charCodeAt(i) >>> 5);
  }
  out.push(0);
  for (let i = 0; i < hrp.length; i += 1) {
    out.push(hrp.charCodeAt(i) & 31);
  }
  return out;
}

function convert5to8Strict(data: readonly number[]): Uint8Array | null {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const value of data) {
    if (value < 0 || value >= 32) return null;
    acc = (acc << 5) | value;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  if (bits >= 5 || ((acc << (8 - bits)) & 0xff) !== 0) {
    return null;
  }
  return new Uint8Array(out);
}

/**
 * Strictly validates a native public `age` recipient key (without invoking
 * any external binary or allowing plugins, SSH keys, passphrases, or secret keys).
 *
 * Accepts ONLY:
 * - Native v1.4.0 post-quantum hybrid recipient: `age1pq1...` (HRP `age1pq`, 1216 bytes)
 * - Native classic X25519 recipient: `age1...` (HRP `age`, 32 bytes)
 */
export function validateAgePublicRecipient(
  rawRecipient: unknown,
): ValidatedAgeRecipient {
  if (typeof rawRecipient !== "string") {
    throw new ValidationError("age public recipient must be a string", {
      code: "INVALID_AGE_RECIPIENT",
    });
  }

  const trimmed = rawRecipient.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("-") ||
    /\s/.test(trimmed) ||
    trimmed.startsWith("AGE-SECRET-KEY-") ||
    trimmed !== trimmed.toLowerCase()
  ) {
    throw new ValidationError(
      "Invalid age recipient: provide a valid lowercase public age1... or age1pq1... key (never a secret key, SSH key, or plugin recipient)",
      { code: "INVALID_AGE_RECIPIENT" },
    );
  }

  const sepIdx = trimmed.lastIndexOf("1");
  if (sepIdx < 3 || sepIdx + 7 > trimmed.length) {
    throw new ValidationError("Malformed age Bech32 recipient", {
      code: "INVALID_AGE_RECIPIENT",
    });
  }

  const hrp = trimmed.slice(0, sepIdx);
  if (hrp !== "age" && hrp !== "age1pq") {
    throw new ValidationError(
      "Unsupported age recipient type: plugins and non-native recipients are strictly disabled",
      { code: "INVALID_AGE_RECIPIENT" },
    );
  }

  const dataPart = trimmed.slice(sepIdx + 1);
  const values: number[] = [];
  for (let i = 0; i < dataPart.length; i += 1) {
    const v = BECH32_CHARSET_MAP.get(dataPart[i]!);
    if (v === undefined) {
      throw new ValidationError("Malformed age Bech32 recipient characters", {
        code: "INVALID_AGE_RECIPIENT",
      });
    }
    values.push(v);
  }

  const polymod = bech32Polymod([...bech32HrpExpand(hrp), ...values]);
  if (polymod !== 1) {
    throw new ValidationError("Invalid age Bech32 recipient checksum", {
      code: "INVALID_AGE_RECIPIENT",
    });
  }

  const payload5 = values.slice(0, -6);
  const decodedBytes = convert5to8Strict(payload5);
  if (!decodedBytes) {
    throw new ValidationError("Invalid age Bech32 recipient padding", {
      code: "INVALID_AGE_RECIPIENT",
    });
  }

  if (hrp === "age") {
    if (decodedBytes.byteLength !== 32) {
      throw new ValidationError("Invalid X25519 age recipient length", {
        code: "INVALID_AGE_RECIPIENT",
      });
    }
    return { kind: "x25519", recipient: trimmed };
  }

  // hrp === "age1pq": ML-KEM-768 (1184 B) + X25519 (32 B) = 1216 bytes
  if (decodedBytes.byteLength !== 1216) {
    throw new ValidationError("Invalid post-quantum age1pq recipient length", {
      code: "INVALID_AGE_RECIPIENT",
    });
  }
  return { kind: "pq", recipient: trimmed };
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function verifyPinnedAgeBinaryIntegrity(filePath: string): string {
  const realPath = fs.realpathSync(filePath);
  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    throw new DomainError("Configured age binary is not a regular file", {
      statusCode: 503,
      code: "AGE_BINARY_UNAVAILABLE",
    });
  }
  fs.accessSync(realPath, fs.constants.X_OK);

  const fingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const cached = verifiedBinaryCache.get(realPath);
  if (cached && cached.fingerprint === fingerprint) {
    return realPath;
  }

  const digest = crypto
    .createHash("sha256")
    .update(fs.readFileSync(realPath))
    .digest("hex");
  if (!PINNED_AGE_BINARY_SHA256S.has(digest)) {
    throw new DomainError(
      "Age binary failed pinned SHA-256 provenance verification",
      {
        statusCode: 503,
        code: "AGE_BINARY_UNTRUSTED",
      },
    );
  }

  verifiedBinaryCache.set(realPath, { fingerprint, sha256: digest });
  return realPath;
}

/**
 * Resolves the fixed, pinned `age` binary path without ever consulting a shell
 * or untrusted PATH entries, and cryptographically verifies its exact SHA-256
 * matches the official pinned `FiloSottile/age` v1.4.0 Linux amd64/arm64 binary.
 *
 * In production (`NODE_ENV === "production"`), only `/usr/local/bin/age` is
 * permitted; `TRESORIUM_AGE_BIN` overrides are strictly rejected unless they
 * resolve to `/usr/local/bin/age` and pass SHA-256 verification.
 */
export function resolvePinnedAgeBinary(overridePath?: string): string {
  const isProd = process.env.NODE_ENV === "production";

  if (overridePath !== undefined) {
    const candidate = overridePath.trim();
    if (!path.isAbsolute(candidate) || !isExecutableFile(candidate)) {
      throw new DomainError("Configured age binary is unavailable", {
        statusCode: 503,
        code: "AGE_BINARY_UNAVAILABLE",
      });
    }
    if (isProd && path.resolve(candidate) !== PRODUCTION_FIXED_AGE_PATH) {
      throw new DomainError("Arbitrary age binary paths are forbidden in production", {
        statusCode: 503,
        code: "AGE_BINARY_UNTRUSTED",
      });
    }
    return verifyPinnedAgeBinaryIntegrity(candidate);
  }

  if (isExecutableFile(PRODUCTION_FIXED_AGE_PATH)) {
    return verifyPinnedAgeBinaryIntegrity(PRODUCTION_FIXED_AGE_PATH);
  }

  const envPath = process.env.TRESORIUM_AGE_BIN?.trim();
  if (envPath) {
    if (isProd && path.resolve(envPath) !== PRODUCTION_FIXED_AGE_PATH) {
      throw new DomainError(
        "TRESORIUM_AGE_BIN override outside /usr/local/bin/age is forbidden in production",
        {
          statusCode: 503,
          code: "AGE_BINARY_UNTRUSTED",
        },
      );
    }
    if (!path.isAbsolute(envPath) || !isExecutableFile(envPath)) {
      throw new DomainError(
        "TRESORIUM_AGE_BIN is not an executable absolute path",
        {
          statusCode: 503,
          code: "AGE_BINARY_UNAVAILABLE",
        },
      );
    }
    return verifyPinnedAgeBinaryIntegrity(envPath);
  }

  // Non-production developer/CI toolchain fallback (still SHA-256 verified!)
  if (!isProd) {
    const devHome = process.env.HOME?.trim();
    if (devHome) {
      const devCandidate = path.join(
        devHome,
        ".local",
        "share",
        "tresorium-toolchain",
        `age-${AGE_PINNED_VERSION}`,
        "age",
        "age",
      );
      if (isExecutableFile(devCandidate)) {
        return verifyPinnedAgeBinaryIntegrity(devCandidate);
      }
    }
  }

  throw new DomainError("Pinned age binary not installed on host", {
    statusCode: 503,
    code: "AGE_BINARY_UNAVAILABLE",
  });
}

/**
 * M3v2-52 public contract: streams plaintext chunks into the pinned official
 * `age` binary via stdin with:
 * - NO shell (`shell: false`)
 * - NO plugins (strict native recipient validation + empty `PATH: ""` child env)
 * - Bounded execution timeout & output byte ceiling
 * - Fail-closed error handling (never returns plaintext bytes on failure)
 */
export async function encryptForRecipient(
  data: AsyncIterable<Uint8Array>,
  recipient: string,
  options: AgeEncryptOptions = {},
): Promise<Uint8Array> {
  const validated = validateAgePublicRecipient(recipient);
  const binPath = resolvePinnedAgeBinary(options.ageBinaryPath);
  const timeoutMs = Math.max(
    500,
    Math.min(60_000, Math.trunc(options.timeoutMs ?? DEFAULT_AGE_TIMEOUT_MS)),
  );
  const maxOutputBytes = Math.max(
    1024,
    Math.trunc(options.maxOutputBytes ?? DEFAULT_MAX_AGE_OUTPUT_BYTES),
  );

  return await new Promise<Uint8Array>((resolve, reject) => {
    const child = spawn(
      binPath,
      ["--encrypt", "--recipient", validated.recipient],
      {
        shell: false,
        env: { PATH: "" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const outChunks: Buffer[] = [];
    let outBytes = 0;
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(
        new DomainError("age encryption timed out", {
          statusCode: 503,
          code: "AGE_ENCRYPTION_TIMEOUT",
        }),
      );
    }, timeoutMs);

    child.on("error", () => {
      fail(
        new DomainError("age encryption failed to start", {
          statusCode: 503,
          code: "AGE_ENCRYPTION_FAILED",
        }),
      );
    });

    child.stdin.on("error", () => {
      // Handled via close / error listener without unhandled stream crashes
    });

    child.stdout.on("data", (chunk: Buffer) => {
      outBytes += chunk.byteLength;
      if (outBytes > maxOutputBytes) {
        fail(
          new DomainError("age encrypted output exceeded safety size limit", {
            statusCode: 500,
            code: "AGE_OUTPUT_TOO_LARGE",
          }),
        );
        return;
      }
      outChunks.push(chunk);
    });

    // Drain stderr without echoing any sensitive data
    child.stderr.on("data", () => {
      // Intentionally discarded after status check (legacy X25519 PQ warning goes to stderr)
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0 || signal !== null || outBytes === 0) {
        reject(
          new DomainError("age encryption failed", {
            statusCode: 503,
            code: "AGE_ENCRYPTION_FAILED",
          }),
        );
        return;
      }
      resolve(new Uint8Array(Buffer.concat(outChunks, outBytes)));
    });

    void (async () => {
      try {
        for await (const chunk of data) {
          if (settled) break;
          if (!(chunk instanceof Uint8Array)) {
            fail(
              new ValidationError("Invalid stream chunk for age encryption", {
                code: "INVALID_AGE_INPUT",
              }),
            );
            return;
          }
          if (!child.stdin.write(chunk)) {
            await new Promise<void>((resDrain) =>
              child.stdin.once("drain", resDrain),
            );
          }
        }
        if (!settled) {
          child.stdin.end();
        }
      } catch {
        fail(
          new DomainError("Failed streaming data into age encryption", {
            statusCode: 500,
            code: "AGE_ENCRYPTION_FAILED",
          }),
        );
      }
    })();
  });
}
