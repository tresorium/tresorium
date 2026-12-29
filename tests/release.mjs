#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TRUSTED_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const DEFAULT_EXPECTED_REPOSITORY = "tresorium/tresorium";
export const REQUIRED_TRIVY_VERSION = "0.77.0";
export const REQUIRED_COSIGN_VERSION = "3.1.6";
export const REQUIRED_PLATFORMS = Object.freeze(["linux/amd64", "linux/arm64"]);

const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const SHA1_COMMIT_RE = /^[0-9a-f]{40}$/;
const SEMVER_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const IMAGE_DIGEST_SUFFIX_RE = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
const ACTION_SHA_PIN_RE =
  /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/;
const ALLOWED_SBOM_FORMATS = new Set([
  "cyclonedx",
  "cyclonedx-json",
  "spdx",
  "spdx-json",
]);

// DER-encoded Fulcio OIDC Issuer extension OIDs:
// 1.3.6.1.4.1.57264.1.8 (v2: OCTET STRING wrapping DER UTF8String)
// 1.3.6.1.4.1.57264.1.1 (v1: OCTET STRING wrapping raw UTF-8)
const FULCIO_OID_ISSUER_V2 = Buffer.from([
  0x06, 0x0a, 0x2b, 0x06, 0x01, 0x04, 0x01, 0x83, 0xbf, 0x30, 0x01, 0x08,
]);
const FULCIO_OID_ISSUER_V1 = Buffer.from([
  0x06, 0x0a, 0x2b, 0x06, 0x01, 0x04, 0x01, 0x83, 0xbf, 0x30, 0x01, 0x01,
]);

let cachedYamlParse = null;

function parseYamlStrict(content) {
  if (!cachedYamlParse) {
    const require = createRequire(import.meta.url);
    cachedYamlParse = require("yaml").parse;
  }
  return cachedYamlParse(content, { uniqueKeys: true });
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeVersion(value) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/^v/i, "");
}

export function validateReleaseTag(tag) {
  return typeof tag === "string" && SEMVER_TAG_RE.test(tag.trim());
}

function readDerLength(buf, offset) {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first < 0x80) {
    return { length: first, nextOffset: offset + 1 };
  }
  const numBytes = first & 0x7f;
  if (numBytes === 0 || offset + 1 + numBytes > buf.length) return null;
  let length = 0;
  for (let i = 0; i < numBytes; i += 1) {
    length = (length << 8) | buf[offset + 1 + i];
  }
  return { length, nextOffset: offset + 1 + numBytes };
}

function extractFulcioIssuerFromCertDer(derBuffer) {
  for (const { oid, wrappedUtf8 } of [
    { oid: FULCIO_OID_ISSUER_V2, wrappedUtf8: true },
    { oid: FULCIO_OID_ISSUER_V1, wrappedUtf8: false },
  ]) {
    const idx = derBuffer.indexOf(oid);
    if (idx === -1) continue;
    let pos = idx + oid.length;
    // Skip optional critical BOOLEAN (0x01 0x01 0xff/0x00)
    if (pos + 3 <= derBuffer.length && derBuffer[pos] === 0x01) {
      const lenInfo = readDerLength(derBuffer, pos + 1);
      if (lenInfo) pos = lenInfo.nextOffset + lenInfo.length;
    }
    // Expect OCTET STRING (0x04)
    if (pos >= derBuffer.length || derBuffer[pos] !== 0x04) continue;
    const octetLen = readDerLength(derBuffer, pos + 1);
    if (!octetLen) continue;
    const extValue = derBuffer.subarray(
      octetLen.nextOffset,
      octetLen.nextOffset + octetLen.length,
    );
    if (wrappedUtf8 && extValue.length >= 2 && extValue[0] === 0x0c) {
      const utf8Len = readDerLength(extValue, 1);
      if (utf8Len) {
        return extValue
          .subarray(utf8Len.nextOffset, utf8Len.nextOffset + utf8Len.length)
          .toString("utf8")
          .trim();
      }
    }
    const rawText = extValue.toString("utf8").trim();
    if (rawText.startsWith("https://")) return rawText;
  }
  return null;
}

/**
 * Parse real `cosign verify` JSON output (plus optional Cosign v3 Sigstore bundle JSON
 * to extract Fulcio X.509 OIDC Issuer & SAN workflow identity when NewBundleFormat strips cert fields).
 */
export function parseCosignVerificationOutput(verifyEntries, bundleDoc = null) {
  const entries = Array.isArray(verifyEntries)
    ? verifyEntries
    : verifyEntries && typeof verifyEntries === "object"
      ? [verifyEntries]
      : [];

  let signedDigest = null;
  let oidcIssuer = null;
  let workflowIdentity = null;

  const failClosed = () => ({
    signatureVerified: false,
    signedDigest: null,
    oidcIssuer: null,
    workflowIdentity: null,
  });

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const digest = entry?.critical?.image?.["docker-manifest-digest"];
    if (typeof digest === "string" && SHA256_DIGEST_RE.test(digest.trim())) {
      const normalizedDigest = digest.trim();
      if (signedDigest && signedDigest !== normalizedDigest) {
        return failClosed();
      }
      signedDigest = normalizedDigest;
    }
    const optional = entry?.optional;
    if (optional && typeof optional === "object") {
      const issuer =
        optional.Issuer ??
        optional.issuer ??
        optional["1.3.6.1.4.1.57264.1.8"] ??
        optional["1.3.6.1.4.1.57264.1.1"];
      if (typeof issuer === "string" && issuer.trim()) {
        oidcIssuer = issuer.trim();
      }
      const subject = optional.Subject ?? optional.subject;
      if (typeof subject === "string" && subject.trim()) {
        workflowIdentity = subject.trim();
      }
    }
  }

  if (bundleDoc !== null && bundleDoc !== undefined) {
    if (typeof bundleDoc !== "object" || Array.isArray(bundleDoc)) {
      return failClosed();
    }
    // Fail closed if a supplied Sigstore bundle lacks a valid in-toto DSSE subject digest matching signedDigest
    const b64Payload = bundleDoc?.dsseEnvelope?.payload;
    if (typeof b64Payload !== "string" || !b64Payload.trim()) {
      return failClosed();
    }
    let bundleDigest = null;
    try {
      const statement = JSON.parse(
        Buffer.from(b64Payload, "base64").toString("utf8"),
      );
      const shaHex = statement?.subject?.[0]?.digest?.sha256;
      if (typeof shaHex === "string" && /^[0-9a-f]{64}$/.test(shaHex)) {
        bundleDigest = `sha256:${shaHex}`;
      }
    } catch {
      return failClosed();
    }
    if (!bundleDigest || (signedDigest && signedDigest !== bundleDigest)) {
      return failClosed();
    }
    signedDigest ??= bundleDigest;

    const rawCertB64 =
      bundleDoc?.verificationMaterial?.certificate?.rawBytes ??
      bundleDoc?.verificationMaterial?.x509CertificateChain?.certificates?.[0]
        ?.rawBytes;
    if (typeof rawCertB64 === "string" && rawCertB64.trim()) {
      try {
        const der = Buffer.from(rawCertB64, "base64");
        const cert = new crypto.X509Certificate(der);
        if (!workflowIdentity && typeof cert.subjectAltName === "string") {
          const uriMatch = /(?:^|,\s*)URI:([^\s,]+)/.exec(cert.subjectAltName);
          if (uriMatch?.[1]) {
            workflowIdentity = uriMatch[1].trim();
          }
        }
        if (!oidcIssuer) {
          oidcIssuer = extractFulcioIssuerFromCertDer(cert.raw);
        }
      } catch {
        return failClosed();
      }
    }
  }

  const signatureVerified = Boolean(
    entries.length > 0 && signedDigest && oidcIssuer && workflowIdentity,
  );
  return {
    signatureVerified,
    signedDigest,
    oidcIssuer,
    workflowIdentity,
  };
}

/**
 * Count unresolved HIGH and CRITICAL vulnerabilities across real Trivy JSON reports.
 */
export function countTrivyHighCritical(reports) {
  if (!Array.isArray(reports) || reports.length === 0) {
    throw new Error("At least one Trivy JSON report is required");
  }
  let count = 0;
  for (const report of reports) {
    if (!report || typeof report !== "object") {
      throw new Error("Invalid Trivy JSON report");
    }
    const results = Array.isArray(report.Results) ? report.Results : [];
    for (const res of results) {
      const vulns = Array.isArray(res?.Vulnerabilities)
        ? res.Vulnerabilities
        : [];
      for (const vuln of vulns) {
        const sev = String(vuln?.Severity ?? "").toUpperCase();
        if (sev === "HIGH" || sev === "CRITICAL") {
          count += 1;
        }
      }
    }
  }
  return count;
}

/**
 * Evaluate a single SARIF 2.1.0 document, resolving effective severity per spec:
 *   result.level ?? rule.defaultConfiguration.level ?? "warning"
 * across both `run.tool.driver.rules` and `run.tool.extensions[].rules`.
 */
export function evaluateSarifDocument(doc, filename = "results.sarif") {
  const errors = [];
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.runs)) {
    return {
      ok: false,
      fileCount: 1,
      errorCount: 1,
      errors: [`${filename}: invalid SARIF document (missing runs array)`],
    };
  }

  let errorCount = 0;
  for (const run of doc.runs) {
    const ruleLevelById = new Map();
    const driverRules = Array.isArray(run?.tool?.driver?.rules)
      ? run.tool.driver.rules
      : [];
    const extensionRules = [];
    const extensions = Array.isArray(run?.tool?.extensions)
      ? run.tool.extensions
      : [];
    for (const ext of extensions) {
      if (Array.isArray(ext?.rules)) {
        extensionRules.push(...ext.rules);
      }
    }
    for (const rule of [...driverRules, ...extensionRules]) {
      if (typeof rule?.id === "string" && rule.id) {
        const defaultLevel = rule?.defaultConfiguration?.level;
        if (typeof defaultLevel === "string" && defaultLevel.trim()) {
          ruleLevelById.set(rule.id, defaultLevel.trim().toLowerCase());
        }
      }
    }

    const results = Array.isArray(run?.results) ? run.results : [];
    for (const res of results) {
      const ruleId = typeof res?.ruleId === "string" ? res.ruleId : undefined;
      let resolvedRuleLevel;
      if (ruleId && ruleLevelById.has(ruleId)) {
        resolvedRuleLevel = ruleLevelById.get(ruleId);
      } else if (
        typeof res?.ruleIndex === "number" &&
        driverRules[res.ruleIndex]?.defaultConfiguration?.level
      ) {
        resolvedRuleLevel = String(
          driverRules[res.ruleIndex].defaultConfiguration.level,
        )
          .trim()
          .toLowerCase();
      }
      const effectiveLevel = (
        typeof res?.level === "string" && res.level.trim()
          ? res.level.trim().toLowerCase()
          : (resolvedRuleLevel ?? "warning")
      );
      if (effectiveLevel === "error") {
        errorCount += 1;
        errors.push(
          `${filename}: [CodeQL error] ${ruleId ?? "unknown-rule"}: ${res?.message?.text ?? ""}`,
        );
      }
    }
  }

  return {
    ok: errorCount === 0,
    fileCount: 1,
    errorCount,
    errors,
  };
}

/**
 * Evaluate all `.sarif` files inside a directory (or a single `.sarif` file path).
 */
export function evaluateSarifDirectory(targetPath) {
  if (!fs.existsSync(targetPath)) {
    return {
      ok: false,
      fileCount: 0,
      errorCount: 1,
      errors: [`SARIF path does not exist: ${targetPath}`],
    };
  }
  const stat = fs.statSync(targetPath);
  const sarifPaths = stat.isFile()
    ? [targetPath]
    : fs
        .readdirSync(targetPath)
        .filter((f) => f.endsWith(".sarif"))
        .sort()
        .map((f) => path.join(targetPath, f));

  if (sarifPaths.length === 0) {
    return {
      ok: false,
      fileCount: 0,
      errorCount: 1,
      errors: [`No .sarif files produced in ${targetPath}`],
    };
  }

  const allErrors = [];
  let totalErrorCount = 0;
  for (const filePath of sarifPaths) {
    const doc = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const evalResult = evaluateSarifDocument(doc, path.basename(filePath));
    totalErrorCount += evalResult.errorCount;
    allErrors.push(...evalResult.errors);
  }

  return {
    ok: totalErrorCount === 0,
    fileCount: sarifPaths.length,
    errorCount: totalErrorCount,
    errors: allErrors,
  };
}

/**
 * Evaluate whether a candidate release artifact satisfies Tresorium's supply-chain trust policy:
 * - Exact OCI digest (`sha256:<64-hex>`) bound to imageRef (for expectedRepository), signature, and multi-arch SBOMs
 * - Verified Cosign 3.1.6 signature with GitHub Actions OIDC issuer and tagged release.yml identity for expectedRepository
 * - Non-empty CycloneDX/SPDX SBOMs covering BOTH linux/amd64 and linux/arm64 matching exact image digest
 * - Trivy 0.77.0 scan with zero unresolved High/Critical vulnerabilities
 * - Corresponding source revision (40-hex commit SHA) + verified GitHub archive URL for exact expectedRepository & tag
 */
export function evaluateReleaseTrust(input, options = {}) {
  const reasons = [];

  if (!input || typeof input !== "object") {
    return {
      allowed: false,
      reasons: ["Release manifest must be a JSON object"],
    };
  }

  // Trust anchor MUST come strictly from verifier/caller policy, never from the untrusted manifest input
  const expectedRepository = String(
    options.expectedRepository ?? DEFAULT_EXPECTED_REPOSITORY,
  ).trim();
  if (!REPO_SLUG_RE.test(expectedRepository)) {
    reasons.push(
      `Invalid expected repository slug: "${expectedRepository || "empty"}"`,
    );
  }
  if (
    typeof input.expectedRepository === "string" &&
    input.expectedRepository.trim() !== "" &&
    input.expectedRepository.trim() !== expectedRepository
  ) {
    reasons.push(
      `Manifest repository ("${input.expectedRepository.trim()}") does not match trusted repository "${expectedRepository}"`,
    );
  }

  const expectedDigest =
    typeof input.expectedDigest === "string" ? input.expectedDigest.trim() : "";
  if (!SHA256_DIGEST_RE.test(expectedDigest)) {
    reasons.push(
      `Expected image digest must be a full sha256 digest (got "${expectedDigest || "empty"}")`,
    );
  }

  const imageRef =
    typeof input.imageRef === "string" ? input.imageRef.trim() : "";
  const expectedImagePrefix = `ghcr.io/${expectedRepository.toLowerCase()}@`;
  if (
    !imageRef ||
    (expectedDigest && !imageRef.endsWith(`@${expectedDigest}`))
  ) {
    reasons.push("Image reference must pin the exact expected @sha256 digest");
  } else if (
    REPO_SLUG_RE.test(expectedRepository) &&
    !imageRef.toLowerCase().startsWith(expectedImagePrefix)
  ) {
    reasons.push(
      `Image reference (${imageRef}) does not belong to expected repository "${expectedRepository}"`,
    );
  }

  const signedDigest =
    typeof input.signedDigest === "string" ? input.signedDigest.trim() : "";
  if (input.signatureVerified !== true || !signedDigest) {
    reasons.push(
      "Image is unsigned or Cosign signature verification did not pass",
    );
  } else if (!SHA256_DIGEST_RE.test(signedDigest)) {
    reasons.push(`Signed digest is malformed ("${signedDigest}")`);
  } else if (expectedDigest && signedDigest !== expectedDigest) {
    reasons.push(
      `Altered digest detected: signed digest (${signedDigest}) does not match expected digest (${expectedDigest})`,
    );
  }

  const cosignVersion = normalizeVersion(input.cosignVersion);
  if (cosignVersion !== REQUIRED_COSIGN_VERSION) {
    reasons.push(
      `Cosign version must be pinned to ${REQUIRED_COSIGN_VERSION} (got "${input.cosignVersion ?? ""}")`,
    );
  }

  const oidcIssuer =
    typeof input.oidcIssuer === "string" ? input.oidcIssuer.trim() : "";
  if (oidcIssuer !== TRUSTED_OIDC_ISSUER) {
    reasons.push(
      `Untrusted OIDC issuer: expected "${TRUSTED_OIDC_ISSUER}", got "${oidcIssuer || "missing"}"`,
    );
  }

  const workflowIdentity =
    typeof input.workflowIdentity === "string"
      ? input.workflowIdentity.trim()
      : "";
  let matchedReleaseTag = null;
  if (REPO_SLUG_RE.test(expectedRepository)) {
    const repoWorkflowRe = new RegExp(
      `^https://github\\.com/${escapeRegExp(expectedRepository)}/\\.github/workflows/release\\.yml@refs/tags/(v\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)$`,
    );
    const idMatch = repoWorkflowRe.exec(workflowIdentity);
    if (!idMatch) {
      reasons.push(
        `Untrusted signing workflow identity (must be release.yml on a semver tag in repository "${expectedRepository}"): "${workflowIdentity || "missing"}"`,
      );
    } else {
      matchedReleaseTag = idMatch[1];
    }
  }

  const sbomFormat =
    typeof input.sbomFormat === "string"
      ? input.sbomFormat.trim().toLowerCase()
      : "";
  const sbomDigest =
    typeof input.sbomDigest === "string" ? input.sbomDigest.trim() : "";
  const sbomComponentCount = Number(input.sbomComponentCount);
  if (input.sbomPresent !== true) {
    reasons.push("Missing SBOM attestation for release image");
  } else {
    if (!ALLOWED_SBOM_FORMATS.has(sbomFormat)) {
      reasons.push(
        `Unsupported or missing SBOM format ("${input.sbomFormat ?? ""}")`,
      );
    }
    if (
      !SHA256_DIGEST_RE.test(sbomDigest) ||
      (expectedDigest && sbomDigest !== expectedDigest)
    ) {
      reasons.push(
        `SBOM digest (${sbomDigest || "missing"}) does not match expected image digest (${expectedDigest})`,
      );
    }
    if (!Number.isInteger(sbomComponentCount) || sbomComponentCount <= 0) {
      reasons.push("SBOM must contain at least one inventoried component");
    }

    const platformSboms = Array.isArray(input.sboms) ? input.sboms : [];
    const coveredPlatforms = new Set();
    for (const entry of platformSboms) {
      const plat =
        typeof entry?.platform === "string" ? entry.platform.trim() : "";
      const fmt =
        typeof entry?.format === "string"
          ? entry.format.trim().toLowerCase()
          : "";
      const dig = typeof entry?.digest === "string" ? entry.digest.trim() : "";
      const count = Number(entry?.componentCount);
      if (
        plat &&
        ALLOWED_SBOM_FORMATS.has(fmt) &&
        SHA256_DIGEST_RE.test(dig) &&
        (!expectedDigest || dig === expectedDigest) &&
        Number.isInteger(count) &&
        count > 0
      ) {
        coveredPlatforms.add(plat);
      }
    }
    for (const requiredPlat of REQUIRED_PLATFORMS) {
      if (!coveredPlatforms.has(requiredPlat)) {
        reasons.push(
          `Missing valid CycloneDX/SPDX SBOM coverage for platform "${requiredPlat}"`,
        );
      }
    }
  }

  const trivyVersion = normalizeVersion(input.trivyVersion);
  if (trivyVersion !== REQUIRED_TRIVY_VERSION) {
    reasons.push(
      `Trivy version must be pinned to ${REQUIRED_TRIVY_VERSION} (got "${input.trivyVersion ?? ""}")`,
    );
  }

  if (
    typeof input.unresolvedHighCritical !== "number" ||
    !Number.isInteger(input.unresolvedHighCritical) ||
    input.unresolvedHighCritical !== 0
  ) {
    reasons.push(
      `Trivy scan blocked release: unresolved High/Critical vulnerabilities must be 0 (got ${String(input.unresolvedHighCritical)})`,
    );
  }

  const sourceRevision =
    typeof input.sourceRevision === "string" ? input.sourceRevision.trim() : "";
  const sourceUrl =
    typeof input.sourceUrl === "string" ? input.sourceUrl.trim() : "";
  if (!SHA1_COMMIT_RE.test(sourceRevision)) {
    reasons.push(
      `Corresponding source revision must be a 40-hex Git commit SHA (got "${sourceRevision || "missing"}")`,
    );
  }
  if (REPO_SLUG_RE.test(expectedRepository) && matchedReleaseTag) {
    const allowedSourceUrls = new Set([
      `https://github.com/${expectedRepository}/archive/refs/tags/${matchedReleaseTag}.tar.gz`,
      `https://github.com/${expectedRepository}/archive/refs/tags/${matchedReleaseTag}.zip`,
      `https://github.com/${expectedRepository}/releases/download/${matchedReleaseTag}/tresorium-${matchedReleaseTag}-corresponding-source.tar.gz`,
    ]);
    if (!allowedSourceUrls.has(sourceUrl)) {
      reasons.push(
        `Corresponding source URL ("${sourceUrl || "missing"}") must point to the official archive for "${expectedRepository}" tag "${matchedReleaseTag}"`,
      );
    }
  } else if (!sourceUrl.startsWith(`https://github.com/${expectedRepository}/`)) {
    reasons.push(
      `Corresponding source URL must belong to repository "${expectedRepository}" (got "${sourceUrl || "missing"}")`,
    );
  }

  return {
    allowed: reasons.length === 0,
    reasons,
  };
}

function collectWritePermissions(permValue, prefix, filename, errors) {
  const writes = [];
  if (typeof permValue === "string") {
    const val = permValue.trim().toLowerCase();
    if (val === "read-all") {
      return { valid: true, writes };
    }
    if (val === "write-all") {
      writes.push(`${prefix}:write-all`);
      return { valid: true, writes };
    }
    errors.push(
      `${filename}: invalid ${prefix} permissions string "${permValue}"`,
    );
    writes.push(`${prefix}:invalid-permissions:write`);
    return { valid: false, writes };
  }
  if (permValue && typeof permValue === "object" && !Array.isArray(permValue)) {
    let valid = true;
    for (const [scope, level] of Object.entries(permValue)) {
      if (typeof level !== "string") {
        valid = false;
        errors.push(
          `${filename}: invalid ${prefix} permission level for "${scope}"`,
        );
        writes.push(`${prefix}:${scope}:invalid:write`);
        continue;
      }
      const normalized = level.trim().toLowerCase();
      if (normalized === "write") {
        writes.push(`${prefix}:${scope}:write`);
      } else if (normalized !== "read" && normalized !== "none") {
        valid = false;
        errors.push(
          `${filename}: unrecognized ${prefix} permission level "${level}" for "${scope}"`,
        );
        writes.push(`${prefix}:${scope}:invalid:write`);
      }
    }
    return { valid, writes };
  }
  errors.push(
    `${filename}: ${prefix} permissions must be "read-all", "write-all", or a mapping`,
  );
  writes.push(`${prefix}:invalid-permissions:write`);
  return { valid: false, writes };
}

const DOCKER_GLOBAL_VALUE_FLAGS = new Set([
  "-c",
  "--context",
  "-H",
  "--host",
  "-l",
  "--log-level",
  "--config",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
]);

const DOCKER_RUN_VALUE_FLAGS = new Set([
  "-a",
  "--attach",
  "--add-host",
  "--annotation",
  "--blkio-weight",
  "--blkio-weight-device",
  "--cap-add",
  "--cap-drop",
  "--cgroup-parent",
  "--cgroupns",
  "--cidfile",
  "--cpu-period",
  "--cpu-quota",
  "--cpu-rt-period",
  "--cpu-rt-runtime",
  "-c",
  "--cpu-shares",
  "--cpus",
  "--cpuset-cpus",
  "--cpuset-mems",
  "--detach-keys",
  "--device",
  "--device-cgroup-rule",
  "--device-read-bps",
  "--device-read-iops",
  "--device-write-bps",
  "--device-write-iops",
  "--dns",
  "--dns-option",
  "--dns-search",
  "--domainname",
  "--entrypoint",
  "-e",
  "--env",
  "--env-file",
  "--expose",
  "--gpus",
  "--group-add",
  "--health-cmd",
  "--health-interval",
  "--health-retries",
  "--health-start-interval",
  "--health-start-period",
  "--health-timeout",
  "-h",
  "--hostname",
  "--ip",
  "--ip6",
  "--ipc",
  "--isolation",
  "--kernel-memory",
  "-l",
  "--label",
  "--label-file",
  "--link",
  "--link-local-ip",
  "--log-driver",
  "--log-opt",
  "--mac-address",
  "-m",
  "--memory",
  "--memory-reservation",
  "--memory-swap",
  "--memory-swappiness",
  "--mount",
  "--name",
  "--net",
  "--network",
  "--network-alias",
  "--oom-score-adj",
  "--pid",
  "--pids-limit",
  "--platform",
  "-p",
  "--publish",
  "--pull",
  "--restart",
  "--runtime",
  "--security-opt",
  "--shm-size",
  "--stop-signal",
  "--stop-timeout",
  "--storage-opt",
  "--sysctl",
  "--tmpfs",
  "--ulimit",
  "-u",
  "--user",
  "--userns",
  "--uts",
  "-v",
  "--volume",
  "--volume-driver",
  "--volumes-from",
  "-w",
  "--workdir",
]);

const DOCKER_PULL_VALUE_FLAGS = new Set(["--platform"]);

function tokenizeShellLine(line) {
  const tokens = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && (quote === "'" || line[i - 1] !== "\\")) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && current === "") {
      break;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      if (current) {
        tokens.push(current);
        current = "";
      }
      if ((ch === "|" || ch === "&") && line[i + 1] === ch) {
        tokens.push(ch + ch);
        i += 1;
      } else {
        tokens.push(ch);
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function extractDockerCliImages(runScript) {
  if (typeof runScript !== "string" || !runScript.includes("docker")) return [];
  const joined = runScript.replace(/\\\r?\n/g, " ");
  const found = [];

  for (const rawLine of joined.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const tokens = tokenizeShellLine(trimmed);
    // Split tokens on command separators (; && || |)
    const segments = [];
    let seg = [];
    for (const tok of tokens) {
      if (tok === ";" || tok === "&&" || tok === "||" || tok === "|") {
        if (seg.length > 0) segments.push(seg);
        seg = [];
      } else {
        seg.push(tok);
      }
    }
    if (seg.length > 0) segments.push(seg);

    for (const cmd of segments) {
      let i = 0;
      // Skip leading env assignments (FOO=bar docker ...)
      while (i < cmd.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(cmd[i])) {
        i += 1;
      }
      if (cmd[i] !== "docker") continue;
      i += 1;
      // Skip docker global options
      while (i < cmd.length && cmd[i].startsWith("-")) {
        const flag = cmd[i];
        i += 1;
        if (!flag.includes("=") && DOCKER_GLOBAL_VALUE_FLAGS.has(flag)) {
          i += 1;
        }
      }
      const subcmd = cmd[i];
      if (subcmd !== "run" && subcmd !== "pull" && subcmd !== "create") {
        continue;
      }
      i += 1;
      const valueFlags =
        subcmd === "pull" ? DOCKER_PULL_VALUE_FLAGS : DOCKER_RUN_VALUE_FLAGS;
      while (i < cmd.length) {
        const arg = cmd[i];
        if (arg === "--") {
          i += 1;
          if (i < cmd.length) {
            found.push(cmd[i]);
          }
          break;
        }
        if (arg.startsWith("-")) {
          i += 1;
          if (!arg.includes("=") && valueFlags.has(arg)) {
            i += 1;
          }
          continue;
        }
        // First positional argument is the image reference
        found.push(arg);
        break;
      }
    }
  }
  return found;
}

function checkImagePin(imageRef, unpinnedImages) {
  if (typeof imageRef !== "string") return;
  const trimmed = imageRef.trim();
  if (!trimmed) return;
  // Dynamic shell/GitHub expressions (e.g. "${IMAGE_REF}", "${{ env.NODE_IMAGE }}")
  if (trimmed.includes("$") || trimmed.includes("${{")) return;
  if (!IMAGE_DIGEST_SUFFIX_RE.test(trimmed)) {
    unpinnedImages.push(trimmed);
  }
}

function checkEnvImages(envObj, unpinnedImages) {
  if (!envObj || typeof envObj !== "object" || Array.isArray(envObj)) return;
  for (const [key, value] of Object.entries(envObj)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || trimmed.includes("$") || trimmed.includes("${{")) continue;
    if (/(?:^|_)IMAGE(?:$|_)/i.test(key)) {
      checkImagePin(trimmed, unpinnedImages);
    }
  }
}

/**
 * Audit a GitHub Actions workflow YAML file using a full YAML 1.2 parser (`yaml`):
 * - Explicit top-level `permissions:` required
 * - PR trigger safety (`pull_request` vs `pull_request_target`) and zero write permissions on PRs
 * - Tag-only release trigger structure
 * - Action SHA pinning (`@[0-9a-f]{40}`) on job-level & step-level `uses`
 * - Container image digest pinning (`@sha256:[0-9a-f]{64}`) across services, containers, env, and `docker run`/`pull`/`create`
 */
export function auditWorkflowSecurity(workflowYaml, filename = "workflow.yml") {
  const errors = [];
  let doc;
  try {
    doc = parseYamlStrict(workflowYaml);
  } catch (err) {
    return {
      filename,
      triggers: [],
      hasPullRequestTrigger: false,
      usesPullRequestTarget: false,
      isTagOnlyRelease: false,
      hasExplicitTopLevelPermissions: false,
      writePermissions: ["top-level:parse-error:write"],
      topLevelWritePermissions: ["top-level:parse-error:write"],
      jobWritePermissions: [],
      unpinnedActions: [],
      unpinnedImages: [],
      errors: [`${filename}: YAML parse error: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return {
      filename,
      triggers: [],
      hasPullRequestTrigger: false,
      usesPullRequestTarget: false,
      isTagOnlyRelease: false,
      hasExplicitTopLevelPermissions: false,
      writePermissions: ["top-level:invalid-document:write"],
      topLevelWritePermissions: ["top-level:invalid-document:write"],
      jobWritePermissions: [],
      unpinnedActions: [],
      unpinnedImages: [],
      errors: [`${filename}: workflow must be a YAML mapping`],
    };
  }

  // Extract triggers from `on` (YAML 1.2 key "on", fallback boolean key "true" if YAML 1.1)
  const onValue = doc.on !== undefined ? doc.on : doc.true;
  const triggers = new Set();
  const pushTags = [];
  const pushBranches = [];

  if (typeof onValue === "string") {
    triggers.add(onValue.trim());
  } else if (Array.isArray(onValue)) {
    for (const item of onValue) {
      if (typeof item === "string" && item.trim()) triggers.add(item.trim());
    }
  } else if (onValue && typeof onValue === "object") {
    for (const [trigName, trigConfig] of Object.entries(onValue)) {
      triggers.add(trigName);
      if (trigName === "push" && trigConfig && typeof trigConfig === "object") {
        if (Array.isArray(trigConfig.tags)) {
          for (const t of trigConfig.tags) pushTags.push(String(t));
        }
        if (Array.isArray(trigConfig.branches)) {
          for (const b of trigConfig.branches) pushBranches.push(String(b));
        }
        if (Array.isArray(trigConfig["branches-ignore"])) {
          for (const b of trigConfig["branches-ignore"])
            pushBranches.push(String(b));
        }
      }
    }
  }

  let hasExplicitTopLevelPermissions = Object.prototype.hasOwnProperty.call(
    doc,
    "permissions",
  );
  const topLevelWritePermissions = [];
  if (!hasExplicitTopLevelPermissions) {
    errors.push(`${filename}: missing explicit top-level permissions block`);
    topLevelWritePermissions.push("top-level:implicit-default:write");
  } else {
    const permAudit = collectWritePermissions(
      doc.permissions,
      "top-level",
      filename,
      errors,
    );
    if (!permAudit.valid) {
      hasExplicitTopLevelPermissions = false;
    }
    topLevelWritePermissions.push(...permAudit.writes);
  }

  const jobWritePermissions = [];
  const unpinnedActions = [];
  const unpinnedImages = [];

  checkEnvImages(doc.env, unpinnedImages);

  const jobs = doc.jobs && typeof doc.jobs === "object" ? doc.jobs : {};
  for (const [jobId, job] of Object.entries(jobs)) {
    if (!job || typeof job !== "object") continue;

    if (Object.prototype.hasOwnProperty.call(job, "permissions")) {
      const jobPermAudit = collectWritePermissions(
        job.permissions,
        `job:${jobId}`,
        filename,
        errors,
      );
      jobWritePermissions.push(...jobPermAudit.writes);
    }

    checkEnvImages(job.env, unpinnedImages);

    // Reusable workflow call (`jobs.<id>.uses`)
    if (typeof job.uses === "string") {
      const actionRef = job.uses.trim();
      if (!actionRef.startsWith("./") && !ACTION_SHA_PIN_RE.test(actionRef)) {
        unpinnedActions.push(actionRef);
      }
    }

    // Job container (`container: image` or `container: { image: ... }`)
    if (typeof job.container === "string") {
      checkImagePin(job.container, unpinnedImages);
    } else if (job.container && typeof job.container === "object") {
      checkImagePin(job.container.image, unpinnedImages);
    }

    // Job service containers
    if (job.services && typeof job.services === "object") {
      for (const svc of Object.values(job.services)) {
        if (svc && typeof svc === "object") {
          checkImagePin(svc.image, unpinnedImages);
        }
      }
    }

    // Job steps
    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (const step of steps) {
      if (!step || typeof step !== "object") continue;

      checkEnvImages(step.env, unpinnedImages);

      if (typeof step.uses === "string") {
        const actionRef = step.uses.trim();
        if (actionRef.startsWith("./")) {
          // Local repository action
        } else if (actionRef.startsWith("docker://")) {
          if (!IMAGE_DIGEST_SUFFIX_RE.test(actionRef.slice("docker://".length))) {
            unpinnedImages.push(actionRef);
          }
        } else if (!ACTION_SHA_PIN_RE.test(actionRef)) {
          unpinnedActions.push(actionRef);
        }
      }

      if (typeof step.run === "string") {
        for (const img of extractDockerCliImages(step.run)) {
          checkImagePin(img, unpinnedImages);
        }
      }
    }
  }

  const triggerList = [...triggers].sort();
  const hasPullRequestTrigger = triggers.has("pull_request");
  const usesPullRequestTarget = triggers.has("pull_request_target");
  const writePermissions = [
    ...topLevelWritePermissions,
    ...jobWritePermissions,
  ];
  const isTagOnlyRelease =
    triggerList.length === 1 &&
    triggerList[0] === "push" &&
    pushBranches.length === 0 &&
    pushTags.length > 0 &&
    pushTags.every((tag) => tag.startsWith("v"));

  if (usesPullRequestTarget) {
    errors.push(`${filename}: pull_request_target trigger is forbidden`);
  }
  if (hasPullRequestTrigger && writePermissions.length > 0) {
    errors.push(
      `${filename}: pull_request workflow must not grant write permissions (${writePermissions.join(", ")})`,
    );
  }
  if (unpinnedActions.length > 0) {
    errors.push(
      `${filename}: unpinned GitHub Actions found (${unpinnedActions.join(", ")})`,
    );
  }
  if (unpinnedImages.length > 0) {
    errors.push(
      `${filename}: unpinned container images found (${unpinnedImages.join(", ")})`,
    );
  }

  return {
    filename,
    triggers: triggerList,
    hasPullRequestTrigger,
    usesPullRequestTarget,
    isTagOnlyRelease,
    hasExplicitTopLevelPermissions,
    writePermissions,
    topLevelWritePermissions,
    jobWritePermissions,
    unpinnedActions,
    unpinnedImages,
    errors,
  };
}

/**
 * Audit a Dockerfile to ensure every external FROM image is pinned by @sha256 digest.
 */
export function auditDockerfileDigests(dockerfileContent) {
  const baseImages = [];
  const unpinnedImages = [];
  const stageAliases = new Set();
  const errors = [];

  for (const rawLine of dockerfileContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!/^FROM\s+/i.test(trimmed)) continue;

    const tokens = trimmed.split(/\s+/).slice(1);
    let idx = 0;
    while (idx < tokens.length && tokens[idx].startsWith("--")) {
      idx += 1;
    }
    const imageRef = tokens[idx];
    if (!imageRef) continue;

    const asIdx = tokens.findIndex(
      (tok, pos) => pos > idx && tok.toUpperCase() === "AS",
    );
    const alias = asIdx !== -1 ? tokens[asIdx + 1] : null;

    if (imageRef.toLowerCase() !== "scratch" && !stageAliases.has(imageRef)) {
      baseImages.push(imageRef);
      if (!IMAGE_DIGEST_SUFFIX_RE.test(imageRef)) {
        unpinnedImages.push(imageRef);
        errors.push(
          `Dockerfile base image is not pinned by @sha256 digest: ${imageRef}`,
        );
      }
    }

    if (alias) {
      stageAliases.add(alias);
    }
  }

  return {
    baseImages,
    unpinnedImages,
    errors,
  };
}

const EXTERNAL_HOSTING_RE =
  /(?:https?:\/\/(?!127\.0\.0\.1|localhost)|supabase\.co|neon\.tech|fly\.dev|railway\.app|vercel\.app|herokuapp\.com|amazonaws\.com|googleapis\.com|sentry\.io|posthog\.com|datadoghq\.com)/i;

/**
 * Audit compose.yaml (via YAML 1.2 parser) for clean 2-service self-hosted isolation:
 * - Strictly `app` and `postgres`
 * - Zero Redis
 * - Zero external cloud/hosting endpoints
 * - Every image pinned by @sha256 digest
 * - Secrets via Docker secrets and internal network
 */
export function auditComposeIsolation(composeYaml) {
  const errors = [];
  let doc;
  try {
    doc = parseYamlStrict(composeYaml);
  } catch (err) {
    return {
      services: [],
      hasRedis: false,
      hasExternalHostingCall: false,
      unpinnedImages: [],
      usesDockerSecrets: false,
      usesInternalNetwork: false,
      errors: [
        `compose.yaml parse error: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }

  const servicesObj =
    doc?.services && typeof doc.services === "object" ? doc.services : {};
  const services = Object.keys(servicesObj);
  const unpinnedImages = [];

  for (const svc of Object.values(servicesObj)) {
    if (svc && typeof svc === "object" && typeof svc.image === "string") {
      if (!IMAGE_DIGEST_SUFFIX_RE.test(svc.image.trim())) {
        unpinnedImages.push(svc.image.trim());
        errors.push(
          `compose.yaml image is not pinned by @sha256 digest: ${svc.image.trim()}`,
        );
      }
    }
  }

  const usesDockerSecrets = Boolean(
    doc?.secrets &&
      typeof doc.secrets === "object" &&
      Object.keys(doc.secrets).length > 0,
  );
  const usesInternalNetwork = Boolean(
    doc?.networks &&
      typeof doc.networks === "object" &&
      Object.prototype.hasOwnProperty.call(doc.networks, "internal"),
  );
  const hasRedis = /\bredis\b/i.test(composeYaml);
  const hasExternalHostingCall = EXTERNAL_HOSTING_RE.test(composeYaml);

  const sortedServices = [...services].sort();
  if (
    sortedServices.length !== 2 ||
    sortedServices[0] !== "app" ||
    sortedServices[1] !== "postgres"
  ) {
    errors.push(
      `compose.yaml must define strictly ["app", "postgres"] services (found ${JSON.stringify(sortedServices)})`,
    );
  }
  if (hasRedis) {
    errors.push("compose.yaml must not reference Redis");
  }
  if (hasExternalHostingCall) {
    errors.push(
      "compose.yaml must not call external hosting or cloud endpoints",
    );
  }
  if (!usesDockerSecrets) {
    errors.push("compose.yaml must mount runtime secrets via Docker secrets");
  }
  if (!usesInternalNetwork) {
    errors.push("compose.yaml must isolate services on an internal network");
  }

  return {
    services,
    hasRedis,
    hasExternalHostingCall,
    unpinnedImages,
    usesDockerSecrets,
    usesInternalNetwork,
    errors,
  };
}

/**
 * Run a full static supply-chain audit across the repository.
 */
export function auditRepositorySupplyChain(repoRoot) {
  const errors = [];
  const workflowsDir = path.join(repoRoot, ".github", "workflows");
  const workflows = [];

  if (!fs.existsSync(workflowsDir)) {
    errors.push("Missing .github/workflows directory");
  } else {
    const files = fs
      .readdirSync(workflowsDir)
      .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
      .sort();

    for (const required of ["verify.yml", "release.yml", "rls.yml"]) {
      if (!files.includes(required)) {
        errors.push(`Missing required workflow: .github/workflows/${required}`);
      }
    }

    for (const file of files) {
      const content = fs.readFileSync(path.join(workflowsDir, file), "utf8");
      const result = auditWorkflowSecurity(content, file);
      workflows.push(result);
      errors.push(...result.errors);
      if (file === "release.yml" && !result.isTagOnlyRelease) {
        errors.push(
          "release.yml must trigger exclusively on semver push tags (v*)",
        );
      }
      if (file === "release.yml" && result.topLevelWritePermissions.length > 0) {
        errors.push(
          `release.yml must not declare top-level write permissions (${result.topLevelWritePermissions.join(", ")})`,
        );
      }
    }
  }

  const dockerfilePath = path.join(repoRoot, "Dockerfile");
  const dockerfile = fs.existsSync(dockerfilePath)
    ? auditDockerfileDigests(fs.readFileSync(dockerfilePath, "utf8"))
    : { baseImages: [], unpinnedImages: [], errors: ["Missing Dockerfile"] };
  errors.push(...dockerfile.errors);

  const composePath = path.join(repoRoot, "compose.yaml");
  const compose = fs.existsSync(composePath)
    ? auditComposeIsolation(fs.readFileSync(composePath, "utf8"))
    : {
        services: [],
        hasRedis: false,
        hasExternalHostingCall: false,
        unpinnedImages: [],
        usesDockerSecrets: false,
        usesInternalNetwork: false,
        errors: ["Missing compose.yaml"],
      };
  errors.push(...compose.errors);

  const dependabotPath = path.join(repoRoot, ".github", "dependabot.yml");
  if (!fs.existsSync(dependabotPath)) {
    errors.push("Missing .github/dependabot.yml");
  } else {
    const depContent = fs.readFileSync(dependabotPath, "utf8");
    const depDoc = parseYamlStrict(depContent);
    const ecosystems = new Set(
      Array.isArray(depDoc?.updates)
        ? depDoc.updates.map((u) => u?.["package-ecosystem"])
        : [],
    );
    for (const eco of ["npm", "github-actions", "docker"]) {
      if (!ecosystems.has(eco)) {
        errors.push(`.github/dependabot.yml missing ecosystem "${eco}"`);
      }
    }
  }

  const securityPath = path.join(repoRoot, "SECURITY.md");
  if (!fs.existsSync(securityPath)) {
    errors.push("Missing SECURITY.md");
  } else {
    const secContent = fs.readFileSync(securityPath, "utf8");
    if (!secContent.includes("security/advisories/new")) {
      errors.push("SECURITY.md missing private vulnerability reporting URL");
    }
    if (!secContent.includes("cosign verify")) {
      errors.push("SECURITY.md missing Cosign verification instructions");
    }
  }

  const noticesPath = path.join(repoRoot, "THIRD_PARTY_NOTICES.md");
  if (!fs.existsSync(noticesPath)) {
    errors.push("Missing THIRD_PARTY_NOTICES.md");
  } else {
    const noticesContent = fs.readFileSync(noticesPath, "utf8");
    for (const token of ["AGPL-3.0-only", "0.77.0", "3.1.6", "Apache-2.0"]) {
      if (!noticesContent.includes(token)) {
        errors.push(`THIRD_PARTY_NOTICES.md missing required token "${token}"`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    workflows,
    compose,
    dockerfile,
  };
}

function parseCliFlags(args) {
  const single = new Map();
  const multi = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith("--")) continue;
    const val = args[i + 1];
    if (val === undefined || val.startsWith("--")) {
      single.set(token, "true");
    } else {
      single.set(token, val);
      const list = multi.get(token) ?? [];
      list.push(val);
      multi.set(token, list);
      i += 1;
    }
  }
  return { single, multi };
}

function isDirectEntrypoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      fs.realpathSync(path.resolve(entry)) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

function runCli(argv) {
  const args = argv.slice(2);
  const mode = args[0];

  if (mode === "--validate-tag") {
    const tag = args[1] ?? "";
    if (validateReleaseTag(tag)) {
      console.log(`RELEASE TAG VALID: ${tag}`);
      process.exit(0);
    }
    console.error(
      `INVALID RELEASE TAG: "${tag}" (expected strict semver vX.Y.Z or vX.Y.Z-prerelease)`,
    );
    process.exit(1);
  }

  if (mode === "--check-sarif") {
    const targetPath = args[1];
    if (!targetPath) {
      console.error("Usage: node tests/release.mjs --check-sarif <sarif-dir-or-file>");
      process.exit(2);
    }
    const result = evaluateSarifDirectory(path.resolve(targetPath));
    if (result.ok) {
      console.log(
        `SARIF CHECK PASSED: ${result.fileCount} file(s), 0 error findings`,
      );
      process.exit(0);
    }
    console.error(`SARIF CHECK FAILED (${result.errorCount} error finding(s)):`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  if (mode === "--verify") {
    const manifestPath = args[1];
    if (!manifestPath) {
      console.error(
        "Usage: node tests/release.mjs --verify <release-manifest.json> [--repo owner/repo]",
      );
      process.exit(2);
    }
    const { single } = parseCliFlags(args.slice(2));
    const expectedRepository = single.get("--repo");
    const raw = fs.readFileSync(manifestPath, "utf8");
    const parsed = JSON.parse(raw);
    const decision = evaluateReleaseTrust(
      parsed,
      expectedRepository ? { expectedRepository } : {},
    );
    if (decision.allowed) {
      console.log(`RELEASE GATE ALLOWED: ${parsed.imageRef}`);
      process.exit(0);
    }
    console.error("RELEASE GATE BLOCKED:");
    for (const reason of decision.reasons) {
      console.error(`  - ${reason}`);
    }
    process.exit(1);
  }

  if (mode === "--build-and-verify") {
    const { single, multi } = parseCliFlags(args.slice(1));
    const outPath = single.get("--out") ?? "release-manifest.json";
    const imageRef = single.get("--image-ref") ?? "";
    const expectedDigest = single.get("--digest") ?? "";
    const repo = single.get("--repo") ?? DEFAULT_EXPECTED_REPOSITORY;
    const tag = single.get("--tag") ?? "";
    const commitSha = single.get("--commit") ?? "";
    const cosignVersion = single.get("--cosign-version") ?? "";
    const trivyVersion = single.get("--trivy-version") ?? "";
    const cosignVerifyPath = single.get("--cosign-verify");
    const cosignBundlePath = single.get("--cosign-bundle");
    const trivyReportPaths = multi.get("--trivy-report") ?? [];
    const sbomSpecs = multi.get("--sbom") ?? [];

    if (!cosignVerifyPath || !fs.existsSync(cosignVerifyPath)) {
      console.error("Missing --cosign-verify JSON output file");
      process.exit(1);
    }
    if (trivyReportPaths.length === 0) {
      console.error("At least one --trivy-report JSON file is required");
      process.exit(1);
    }

    const verifyJson = JSON.parse(fs.readFileSync(cosignVerifyPath, "utf8"));
    const bundleJson =
      cosignBundlePath && fs.existsSync(cosignBundlePath)
        ? JSON.parse(fs.readFileSync(cosignBundlePath, "utf8"))
        : null;
    const cosignInfo = parseCosignVerificationOutput(verifyJson, bundleJson);

    const trivyDocs = trivyReportPaths.map((p) =>
      JSON.parse(fs.readFileSync(p, "utf8")),
    );
    const unresolvedHighCritical = countTrivyHighCritical(trivyDocs);

    const sboms = [];
    let totalComponents = 0;
    for (const spec of sbomSpecs) {
      const eqIdx = spec.indexOf("=");
      if (eqIdx === -1) {
        console.error(`Invalid --sbom spec "${spec}" (expected platform=path)`);
        process.exit(1);
      }
      const platform = spec.slice(0, eqIdx).trim();
      const filePath = spec.slice(eqIdx + 1).trim();
      if (!fs.existsSync(filePath)) {
        console.error(`Missing SBOM file for ${platform}: ${filePath}`);
        process.exit(1);
      }
      const doc = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const format =
        String(doc?.bomFormat ?? "").toLowerCase() === "cyclonedx"
          ? "cyclonedx"
          : String(doc?.bomFormat ?? "");
      const componentCount = Array.isArray(doc?.components)
        ? doc.components.length
        : 0;
      totalComponents += componentCount;
      sboms.push({
        platform,
        format,
        digest: expectedDigest,
        componentCount,
      });
    }

    const manifest = {
      expectedRepository: repo,
      imageRef,
      expectedDigest,
      signedDigest: cosignInfo.signedDigest,
      signatureVerified: cosignInfo.signatureVerified,
      cosignVersion,
      trivyVersion,
      oidcIssuer: cosignInfo.oidcIssuer,
      workflowIdentity: cosignInfo.workflowIdentity,
      sbomPresent: sboms.length > 0,
      sbomFormat: sboms[0]?.format ?? null,
      sbomDigest: sboms.length > 0 ? expectedDigest : null,
      sbomComponentCount: totalComponents,
      sboms,
      unresolvedHighCritical,
      sourceRevision: commitSha,
      sourceUrl: `https://github.com/${repo}/archive/refs/tags/${tag}.tar.gz`,
    };

    fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

    const decision = evaluateReleaseTrust(manifest, {
      expectedRepository: repo,
    });
    if (decision.allowed) {
      console.log(`RELEASE GATE ALLOWED: ${manifest.imageRef}`);
      process.exit(0);
    }
    console.error("RELEASE GATE BLOCKED:");
    for (const reason of decision.reasons) {
      console.error(`  - ${reason}`);
    }
    process.exit(1);
  }

  if (mode === "--audit-repo") {
    const defaultRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
    );
    const targetRoot = args[1] ? path.resolve(args[1]) : defaultRoot;
    const result = auditRepositorySupplyChain(targetRoot);
    if (result.ok) {
      console.log(
        `REPO AUDIT PASSED: ${result.workflows.length} workflow(s), Dockerfile (${result.dockerfile.baseImages.length} base image(s)), compose.yaml (${result.compose.services.join(", ")})`,
      );
      process.exit(0);
    }
    console.error("REPO AUDIT FAILED:");
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.error(
    "Usage:\n" +
      "  node tests/release.mjs --validate-tag <vX.Y.Z>\n" +
      "  node tests/release.mjs --check-sarif <dir-or-file>\n" +
      "  node tests/release.mjs --verify <release-manifest.json> [--repo owner/repo]\n" +
      "  node tests/release.mjs --build-and-verify --out <file> ...\n" +
      "  node tests/release.mjs --audit-repo [repoRoot]",
  );
  process.exit(2);
}

if (isDirectEntrypoint()) {
  runCli(process.argv);
}
