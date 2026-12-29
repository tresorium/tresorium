#!/usr/bin/env node
/**
 * Cryptographic Sigsum v2 transparency proof verifier for official
 * FiloSottile/age v1.4.0 release tarballs (zero external dependencies;
 * uses Node.js native OpenSSL Ed25519 + SHA-256).
 *
 * Implements the exact verification algorithm from:
 * - https://github.com/FiloSottile/age/blob/v1.4.0/SIGSUM.md
 * - sigsum.org/sigsum-go@v0.13.1 (sigsum-generic-2025-1 builtin policy)
 *
 * Usage:
 *   node scripts/verify-age-sigsum.mjs <archive-path> <proof-path>
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Official FiloSottile/age release signing keys from v1.4.0 SIGSUM.md
export const AGE_SIGSUM_SUBMITTER_SSH_KEYS = Object.freeze([
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM1WpnEswJLPzvXJDiswowy48U+G+G1kmgwUE2eaRHZG",
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAz2WM5CyPLqiNjk7CLl4roDXwKhQ0QExXLebukZEZFS",
]);

// Official sigsum-generic-2025-1 policy (sigsum.org/sigsum-go@v0.13.1)
export const SIGSUM_GENERIC_2025_1_POLICY = Object.freeze({
  name: "sigsum-generic-2025-1",
  logs: Object.freeze([
    {
      name: "seasalp.glasklar.is",
      pubKeyHex:
        "0ec7e16843119b120377a73913ac6acbc2d03d82432e2c36b841b09a95841f25",
    },
    {
      name: "ginkgo.tlog.mullvad.net",
      pubKeyHex:
        "f00c159663d09bbda6131ee1816863b6adcacfe80b0b288000b11aba8fe38314",
    },
  ]),
  witnesses: Object.freeze([
    {
      name: "witness.glasklar.is",
      pubKeyHex:
        "b2106db9065ec97f25e09c18839216751a6e26d8ed8b41e485a563d3d1498536",
    },
    {
      name: "witness.mullvad.net",
      pubKeyHex:
        "15d6d0141543247b74bab3c1076372d9c894f619c376d64b29aa312cc00f61ad",
    },
    {
      name: "tillitis.se/tillitis-witness-1",
      pubKeyHex:
        "076be8c9ee7ea60916f0df3608c945d7730082ecb37749dad2c9ed339fea770c",
    },
  ]),
  quorumThreshold: 2,
});

const ED25519_SPKI_PREFIX = Buffer.from(
  "302a300506032b6570032100",
  "hex",
);

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest();
}

function ed25519PublicKeyFromRaw32(raw32) {
  if (!Buffer.isBuffer(raw32) || raw32.byteLength !== 32) {
    throw new Error("Expected 32-byte raw Ed25519 public key");
  }
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw32]),
    format: "der",
    type: "spki",
  });
}

function parseSshEd25519Raw32(line) {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2 || parts[0] !== "ssh-ed25519") {
    throw new Error(`Unsupported SSH public key line: ${line}`);
  }
  const blob = Buffer.from(parts[1], "base64");
  if (blob.byteLength < 8) {
    throw new Error("Truncated SSH key blob");
  }
  const typeLen = blob.readUInt32BE(0);
  if (4 + typeLen + 4 > blob.byteLength) {
    throw new Error("Malformed SSH key type field");
  }
  const keyType = blob.subarray(4, 4 + typeLen).toString("utf8");
  if (keyType !== "ssh-ed25519") {
    throw new Error(`Expected ssh-ed25519 blob, got ${keyType}`);
  }
  const keyOffset = 4 + typeLen;
  const keyLen = blob.readUInt32BE(keyOffset);
  if (keyLen !== 32 || keyOffset + 4 + keyLen !== blob.byteLength) {
    throw new Error(`Unexpected Ed25519 public key length: ${keyLen}`);
  }
  return Buffer.from(blob.subarray(keyOffset + 4, keyOffset + 4 + 32));
}

function decodeHexExact(hex, expectedBytes, label) {
  if (typeof hex !== "string" || !/^[0-9a-f]+$/.test(hex)) {
    throw new Error(`Invalid hex for ${label}`);
  }
  if (hex.length !== expectedBytes * 2) {
    throw new Error(
      `Invalid length for ${label}: expected ${expectedBytes * 2} hex chars`,
    );
  }
  return Buffer.from(hex, "hex");
}

function parseUint64(raw, label) {
  if (typeof raw !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(raw)) {
    throw new Error(`Invalid integer for ${label}: ${raw}`);
  }
  const n = BigInt(raw);
  if (n > 0xffffffffffffffffn) {
    throw new Error(`Integer overflow for ${label}`);
  }
  return n;
}

function bitLength64(value) {
  let v = value;
  let bits = 0;
  while (v > 0n) {
    v >>= 1n;
    bits += 1;
  }
  return bits;
}

function popCount64(value) {
  let v = value;
  let count = 0;
  while (v > 0n) {
    if ((v & 1n) === 1n) count += 1;
    v >>= 1n;
  }
  return count;
}

function expectedPathLength(index, size) {
  const k = bitLength64(index ^ (size - 1n));
  return k + popCount64(index >> BigInt(k));
}

function hashLeafNode(leafBytes) {
  return sha256(Buffer.concat([Buffer.from([0x00]), leafBytes]));
}

function hashInteriorNode(left, right) {
  return sha256(Buffer.concat([Buffer.from([0x01]), left, right]));
}

function verifyMerkleInclusion(leafHash, leafIndex, treeSize, rootHash, pathNodes) {
  if (treeSize === 0n) {
    throw new Error("Invalid empty Merkle tree (size=0)");
  }
  if (leafIndex >= treeSize) {
    throw new Error("Merkle leaf_index out of range");
  }
  if (treeSize === 1n) {
    if (pathNodes.length !== 0) {
      throw new Error("Non-empty inclusion path for size=1 tree");
    }
    if (!leafHash.equals(rootHash)) {
      throw new Error("Merkle root mismatch for size=1 tree");
    }
    return;
  }

  const wantLen = expectedPathLength(leafIndex, treeSize);
  if (pathNodes.length !== wantLen) {
    throw new Error(
      `Merkle inclusion path length mismatch: got ${pathNodes.length}, want ${wantLen}`,
    );
  }

  let r = leafHash;
  let fn = leafIndex;
  let idx = 0;
  for (let sn = treeSize - 1n; sn > 0n; fn >>= 1n, sn >>= 1n) {
    if ((fn & 1n) === 1n) {
      r = hashInteriorNode(pathNodes[idx], r);
      idx += 1;
    } else if (fn < sn) {
      r = hashInteriorNode(r, pathNodes[idx]);
      idx += 1;
    }
  }
  if (idx !== pathNodes.length) {
    throw new Error("Unused Merkle inclusion path nodes");
  }
  if (!r.equals(rootHash)) {
    throw new Error("Merkle inclusion proof root mismatch");
  }
}

export function parseSigsumProofV2(proofText) {
  const normalized = proofText.replace(/\r\n/g, "\n");
  const blocks = normalized.trimEnd().split("\n\n");
  if (blocks.length < 2 || blocks.length > 3) {
    throw new Error(`Invalid Sigsum proof block count: ${blocks.length}`);
  }

  const headerLines = blocks[0].split("\n");
  let version = null;
  let logKeyHash = null;
  let leafKeyHash = null;
  let leafSignature = null;

  for (const line of headerLines) {
    const eq = line.indexOf("=");
    if (eq <= 0) throw new Error(`Malformed header line: ${line}`);
    const key = line.slice(0, eq);
    const val = line.slice(eq + 1);
    if (key === "version") {
      version = parseUint64(val, "version");
    } else if (key === "log") {
      logKeyHash = decodeHexExact(val, 32, "log");
    } else if (key === "leaf") {
      const parts = val.split(" ");
      if (parts.length !== 2) {
        throw new Error("Sigsum v2 leaf line must have 2 fields (key_hash signature)");
      }
      leafKeyHash = decodeHexExact(parts[0], 32, "leaf.key_hash");
      leafSignature = decodeHexExact(parts[1], 64, "leaf.signature");
    } else {
      throw new Error(`Unexpected header key: ${key}`);
    }
  }

  if (version !== 2n) {
    throw new Error(`Unsupported Sigsum proof version: ${String(version)} (expected 2)`);
  }
  if (!logKeyHash || !leafKeyHash || !leafSignature) {
    throw new Error("Incomplete Sigsum proof header");
  }

  const headLines = blocks[1].split("\n");
  let size = null;
  let rootHash = null;
  let treeSignature = null;
  const cosignatures = [];
  const seenCosigners = new Set();

  for (const line of headLines) {
    const eq = line.indexOf("=");
    if (eq <= 0) throw new Error(`Malformed tree head line: ${line}`);
    const key = line.slice(0, eq);
    const val = line.slice(eq + 1);
    if (key === "size") {
      size = parseUint64(val, "size");
    } else if (key === "root_hash") {
      rootHash = decodeHexExact(val, 32, "root_hash");
    } else if (key === "signature") {
      treeSignature = decodeHexExact(val, 64, "signature");
    } else if (key === "cosignature") {
      const parts = val.split(" ");
      if (parts.length !== 3) {
        throw new Error("Malformed cosignature line");
      }
      const witnessKeyHashHex = parts[0];
      const witnessKeyHash = decodeHexExact(
        witnessKeyHashHex,
        32,
        "cosignature.key_hash",
      );
      if (seenCosigners.has(witnessKeyHashHex)) {
        throw new Error(`Duplicate cosignature for witness ${witnessKeyHashHex}`);
      }
      seenCosigners.add(witnessKeyHashHex);
      cosignatures.push({
        witnessKeyHash,
        witnessKeyHashHex,
        timestamp: parseUint64(parts[1], "cosignature.timestamp"),
        signature: decodeHexExact(parts[2], 64, "cosignature.signature"),
      });
    } else {
      throw new Error(`Unexpected tree head key: ${key}`);
    }
  }

  if (size === null || !rootHash || !treeSignature) {
    throw new Error("Incomplete Sigsum tree head");
  }

  let leafIndex = 0n;
  const nodeHashes = [];
  if (size > 1n) {
    if (blocks.length !== 3) {
      throw new Error("Missing Merkle inclusion proof block");
    }
    const incLines = blocks[2].split("\n");
    let sawIndex = false;
    for (const line of incLines) {
      const eq = line.indexOf("=");
      if (eq <= 0) throw new Error(`Malformed inclusion line: ${line}`);
      const key = line.slice(0, eq);
      const val = line.slice(eq + 1);
      if (key === "leaf_index") {
        if (sawIndex) throw new Error("Duplicate leaf_index");
        leafIndex = parseUint64(val, "leaf_index");
        sawIndex = true;
      } else if (key === "node_hash") {
        nodeHashes.push(decodeHexExact(val, 32, "node_hash"));
      } else {
        throw new Error(`Unexpected inclusion key: ${key}`);
      }
    }
    if (!sawIndex) {
      throw new Error("Missing leaf_index in inclusion proof");
    }
  } else if (blocks.length !== 2) {
    throw new Error("Unexpected inclusion block for size=1 tree");
  }

  return {
    version: 2,
    logKeyHash,
    logKeyHashHex: logKeyHash.toString("hex"),
    leafKeyHash,
    leafKeyHashHex: leafKeyHash.toString("hex"),
    leafSignature,
    size,
    rootHash,
    treeSignature,
    cosignatures,
    leafIndex,
    nodeHashes,
  };
}

/**
 * Verifies a Sigsum v2 proof against archive bytes, pinned FiloSottile/age
 * submitter keys, and the sigsum-generic-2025-1 log + 2-of-3 witness policy.
 */
export function verifyAgeSigsumProof(
  archiveBytes,
  proofText,
  options = {},
) {
  const submitterSshKeys =
    options.submitterSshKeys ?? AGE_SIGSUM_SUBMITTER_SSH_KEYS;
  const policy = options.policy ?? SIGSUM_GENERIC_2025_1_POLICY;

  const proof = parseSigsumProofV2(proofText);

  // 1. Resolve pinned submitter key matching proof.leafKeyHash
  const submitterMap = new Map();
  for (const sshLine of submitterSshKeys) {
    const raw32 = parseSshEd25519Raw32(sshLine);
    submitterMap.set(sha256(raw32).toString("hex"), raw32);
  }
  const submitterRaw32 = submitterMap.get(proof.leafKeyHashHex);
  if (!submitterRaw32) {
    throw new Error(
      `Untrusted submitter key hash in Sigsum proof: ${proof.leafKeyHashHex}`,
    );
  }

  // 2. Verify Ed25519 leaf signature over sigsum.org/v1/tree-leaf\0 || sha256(sha256(archive))
  const msgHash = sha256(archiveBytes);
  const checksum = sha256(msgHash);
  const leafSignedData = Buffer.concat([
    Buffer.from("sigsum.org/v1/tree-leaf", "utf8"),
    Buffer.from([0x00]),
    checksum,
  ]);
  const leafValid = crypto.verify(
    null,
    leafSignedData,
    ed25519PublicKeyFromRaw32(submitterRaw32),
    proof.leafSignature,
  );
  if (!leafValid) {
    throw new Error("Invalid Sigsum leaf Ed25519 signature");
  }

  // 3. Resolve pinned policy log & verify Ed25519 signed tree head
  const logMap = new Map();
  for (const logEntry of policy.logs) {
    const raw32 = decodeHexExact(logEntry.pubKeyHex, 32, `log:${logEntry.name}`);
    logMap.set(sha256(raw32).toString("hex"), {
      name: logEntry.name,
      raw32,
    });
  }
  const trustedLog = logMap.get(proof.logKeyHashHex);
  if (!trustedLog) {
    throw new Error(
      `Untrusted Sigsum log key hash: ${proof.logKeyHashHex} (not in ${policy.name})`,
    );
  }

  const origin = `sigsum.org/v1/tree/${proof.logKeyHashHex}`;
  const checkpoint = `${origin}\n${proof.size.toString(10)}\n${proof.rootHash.toString("base64")}\n`;
  const treeSigValid = crypto.verify(
    null,
    Buffer.from(checkpoint, "utf8"),
    ed25519PublicKeyFromRaw32(trustedLog.raw32),
    proof.treeSignature,
  );
  if (!treeSigValid) {
    throw new Error("Invalid Sigsum signed tree head Ed25519 signature");
  }

  // 4. Verify witness cosignatures against policy quorum (2 of 3)
  const witnessMap = new Map();
  for (const w of policy.witnesses) {
    const raw32 = decodeHexExact(w.pubKeyHex, 32, `witness:${w.name}`);
    witnessMap.set(sha256(raw32).toString("hex"), {
      name: w.name,
      raw32,
    });
  }
  const verifiedWitnesses = [];
  for (const cs of proof.cosignatures) {
    const witness = witnessMap.get(cs.witnessKeyHashHex);
    if (!witness) continue;
    const cosignedData = `cosignature/v1\ntime ${cs.timestamp.toString(10)}\n${checkpoint}`;
    const ok = crypto.verify(
      null,
      Buffer.from(cosignedData, "utf8"),
      ed25519PublicKeyFromRaw32(witness.raw32),
      cs.signature,
    );
    if (!ok) {
      throw new Error(`Invalid Sigsum witness cosignature from ${witness.name}`);
    }
    verifiedWitnesses.push(witness.name);
  }
  if (verifiedWitnesses.length < policy.quorumThreshold) {
    throw new Error(
      `Sigsum witness quorum not met: verified ${verifiedWitnesses.length}/${policy.quorumThreshold} (${policy.name})`,
    );
  }

  // 5. Verify Merkle inclusion proof
  const leafBinary = Buffer.concat([
    checksum,
    proof.leafSignature,
    proof.leafKeyHash,
  ]);
  const leafHash = hashLeafNode(leafBinary);
  verifyMerkleInclusion(
    leafHash,
    proof.leafIndex,
    proof.size,
    proof.rootHash,
    proof.nodeHashes,
  );

  return {
    ok: true,
    policy: policy.name,
    archiveSha256: msgHash.toString("hex"),
    submitterKeyHash: proof.leafKeyHashHex,
    logName: trustedLog.name,
    logKeyHash: proof.logKeyHashHex,
    treeSize: proof.size.toString(10),
    leafIndex: proof.leafIndex.toString(10),
    verifiedWitnesses,
  };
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

if (isDirectEntrypoint()) {
  const [archivePath, proofPath] = process.argv.slice(2);
  if (!archivePath || !proofPath) {
    console.error(
      "Usage: node scripts/verify-age-sigsum.mjs <archive-path> <proof-path>",
    );
    process.exit(2);
  }
  try {
    const archiveBytes = fs.readFileSync(archivePath);
    const proofText = fs.readFileSync(proofPath, "utf8");
    const result = verifyAgeSigsumProof(archiveBytes, proofText);
    console.log(
      `SIGSUM PROOF VERIFIED: sha256=${result.archiveSha256} log=${result.logName} witnesses=${result.verifiedWitnesses.join(",")} (policy=${result.policy})`,
    );
  } catch (err) {
    console.error(
      `SIGSUM PROOF VERIFICATION FAILED: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
