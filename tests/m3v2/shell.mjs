#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

export const SHELL_GZIP_LIMIT_BYTES = 256_000;
export const SHELL_WAVE_A_BASELINE_GZIP_BYTES = 213_030;

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const DEFAULT_DIST_DIR = path.join(REPO_ROOT, "apps/web/dist");

function isJsFile(filePath) {
  return /\.(?:m?js|cjs)$/i.test(filePath);
}

/**
 * Measures the total gzipped bytes of all unique initial entry JS chunks and
 * their recursive static `imports` from the Vite build manifest, strictly
 * excluding lazy `dynamicImports`.
 */
export function measureInitialShellBundle(distDir = DEFAULT_DIST_DIR) {
  const manifestCandidates = [
    path.join(distDir, ".vite/manifest.json"),
    path.join(distDir, "manifest.json"),
  ];
  const manifestPath = manifestCandidates.find((candidate) =>
    fs.existsSync(candidate),
  );
  if (!manifestPath) {
    throw new Error(
      `Vite build manifest not found in ${distDir} (checked .vite/manifest.json and manifest.json). Run "pnpm --filter @tresorium/web build" first.`,
    );
  }

  const rawManifest = fs.readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(rawManifest);
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`Invalid Vite manifest JSON at ${manifestPath}`);
  }

  const entryKeys = Object.entries(manifest)
    .filter(([, chunk]) => chunk && chunk.isEntry === true)
    .map(([key]) => key)
    .sort();

  if (entryKeys.length === 0) {
    throw new Error(
      `Vite manifest at ${manifestPath} contains no entry chunks (isEntry === true)`,
    );
  }

  const visitedKeys = new Set();
  const uniqueJsFiles = new Map();
  const queue = [...entryKeys];

  while (queue.length > 0) {
    const key = queue.shift();
    if (!key || visitedKeys.has(key)) continue;
    visitedKeys.add(key);

    const chunk = manifest[key];
    if (!chunk || typeof chunk !== "object") {
      throw new Error(
        `Vite manifest references missing static import chunk "${key}"`,
      );
    }

    if (typeof chunk.file === "string" && isJsFile(chunk.file)) {
      if (!uniqueJsFiles.has(chunk.file)) {
        const absFile = path.join(distDir, chunk.file);
        if (!fs.existsSync(absFile)) {
          throw new Error(
            `Manifest chunk file "${chunk.file}" not found at ${absFile}`,
          );
        }
        const buf = fs.readFileSync(absFile);
        const gzipBytes = zlib.gzipSync(buf).byteLength;
        uniqueJsFiles.set(chunk.file, {
          key,
          file: chunk.file,
          rawBytes: buf.byteLength,
          gzipBytes,
          isEntry: chunk.isEntry === true,
        });
      }
    }

    // Traverse ONLY static `imports` (strictly exclude `dynamicImports` / lazy chunks)
    if (Array.isArray(chunk.imports)) {
      for (const staticImportKey of chunk.imports) {
        if (typeof staticImportKey === "string" && !visitedKeys.has(staticImportKey)) {
          queue.push(staticImportKey);
        }
      }
    }
  }

  if (uniqueJsFiles.size === 0) {
    throw new Error(
      `No initial JS chunks resolved from entries (${entryKeys.join(", ")}) in ${manifestPath}`,
    );
  }

  const files = [...uniqueJsFiles.values()].sort((a, b) =>
    a.file.localeCompare(b.file),
  );
  const totalRawBytes = files.reduce((sum, f) => sum + f.rawBytes, 0);
  const totalGzipBytes = files.reduce((sum, f) => sum + f.gzipBytes, 0);

  return {
    manifestPath,
    entryKeys,
    files,
    totalRawBytes,
    totalGzipBytes,
    limitBytes: SHELL_GZIP_LIMIT_BYTES,
    baselineWaveAGzipBytes: SHELL_WAVE_A_BASELINE_GZIP_BYTES,
    deltaFromWaveABytes: totalGzipBytes - SHELL_WAVE_A_BASELINE_GZIP_BYTES,
    withinBudget: totalGzipBytes <= SHELL_GZIP_LIMIT_BYTES,
  };
}

function main() {
  const args = process.argv.slice(2);
  const jsonOutput = args.includes("--json");
  const positional = args.filter((a) => !a.startsWith("--"));
  const distDir = positional[0] ? path.resolve(positional[0]) : DEFAULT_DIST_DIR;
  const report = measureInitialShellBundle(distDir);

  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          ...report,
          manifestPath:
            path.relative(REPO_ROOT, report.manifestPath) || report.manifestPath,
        },
        null,
        2,
      ),
    );
    if (!report.withinBudget) {
      process.exit(1);
    }
    return;
  }

  console.log(
    `Tresorium initial JS shell measurement (${path.relative(REPO_ROOT, report.manifestPath) || report.manifestPath}):`,
  );
  console.log(`  Entries: ${report.entryKeys.join(", ")}`);
  for (const item of report.files) {
    const tag = item.isEntry ? "[entry]" : "[static]";
    console.log(
      `  ${tag} ${item.file} — raw: ${item.rawBytes} B, gzip: ${item.gzipBytes} B`,
    );
  }
  const deltaSign = report.deltaFromWaveABytes >= 0 ? "+" : "";
  console.log(
    `  TOTAL unique initial JS: raw ${report.totalRawBytes} B, gzip ${report.totalGzipBytes} B / limit ${report.limitBytes} B (${((report.totalGzipBytes / report.limitBytes) * 100).toFixed(1)}%, ${deltaSign}${report.deltaFromWaveABytes} B vs Wave A baseline ${report.baselineWaveAGzipBytes} B)`,
  );

  if (!report.withinBudget) {
    console.error(
      `FAIL: Initial JS shell gzip size ${report.totalGzipBytes} B exceeds limit ${report.limitBytes} B (+${report.totalGzipBytes - report.limitBytes} B).`,
    );
    process.exit(1);
  }
  console.log(
    `PASS: Initial JS shell gzip size (${report.totalGzipBytes} B) is within the ${report.limitBytes} B budget.`,
  );
}

const isDirectCli =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectCli) {
  try {
    main();
  } catch (err) {
    console.error(
      `FAIL: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
