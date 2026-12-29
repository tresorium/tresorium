import { assertNoCardSecretsInText } from "../cardSecrets.js";
import {
  normalizeBrokerHeaderCell,
  parseBrokerDateTime,
  UNBOUND_PORTFOLIO_ID,
} from "../broker.js";
import {
  assertIsoDay,
  assertPgBigInt,
  currencyScale,
  minor,
  MoneyOverflowError,
  normalizeCurrency,
  roundRatio,
  type SupportedCurrency,
} from "../money.js";
import type { Grid } from "../ports.js";
import {
  type Currency,
  type Day,
  type Id,
  type Instant,
  type Money,
  type Qty,
  type Ratio,
  ValidationError,
} from "../types.js";
import {
  MAX_INSTRUMENT_SCALE,
  type Trade,
  type TradeKind,
} from "./trades.js";

export const CRYPTO_CHAINS = [
  "bitcoin",
  "ethereum",
  "base",
  "arbitrum",
  "polygon",
  "solana",
] as const;
export type CryptoChain = (typeof CRYPTO_CHAINS)[number];

export const CRYPTO_MANUAL_CHAINS = [...CRYPTO_CHAINS, "other"] as const;
export type CryptoManualChain = (typeof CRYPTO_MANUAL_CHAINS)[number];

export const CRYPTO_RECONCILIATION_CHOICES = [
  "prefer_observed",
  "prefer_manual",
] as const;
export type CryptoReconciliationChoice =
  (typeof CRYPTO_RECONCILIATION_CHOICES)[number];

export interface CryptoChainMeta {
  readonly chain: CryptoChain;
  readonly kind: "utxo" | "evm" | "solana";
  readonly nativeSymbol: string;
  readonly defaultCoingeckoId: string;
  readonly nativeScale: number;
  readonly evmChainIdHex?: string;
  readonly evmChainIdBigInt?: bigint;
}

export const CRYPTO_CHAIN_META: Readonly<Record<CryptoChain, CryptoChainMeta>> =
  Object.freeze({
    bitcoin: Object.freeze({
      chain: "bitcoin",
      kind: "utxo",
      nativeSymbol: "BTC",
      defaultCoingeckoId: "bitcoin",
      nativeScale: 8,
    }),
    ethereum: Object.freeze({
      chain: "ethereum",
      kind: "evm",
      nativeSymbol: "ETH",
      defaultCoingeckoId: "ethereum",
      nativeScale: 18,
      evmChainIdHex: "0x1",
      evmChainIdBigInt: 1n,
    }),
    base: Object.freeze({
      chain: "base",
      kind: "evm",
      nativeSymbol: "ETH",
      defaultCoingeckoId: "ethereum",
      nativeScale: 18,
      evmChainIdHex: "0x2105",
      evmChainIdBigInt: 8453n,
    }),
    arbitrum: Object.freeze({
      chain: "arbitrum",
      kind: "evm",
      nativeSymbol: "ETH",
      defaultCoingeckoId: "ethereum",
      nativeScale: 18,
      evmChainIdHex: "0xa4b1",
      evmChainIdBigInt: 42161n,
    }),
    polygon: Object.freeze({
      chain: "polygon",
      kind: "evm",
      nativeSymbol: "POL",
      defaultCoingeckoId: "polygon-ecosystem-token",
      nativeScale: 18,
      evmChainIdHex: "0x89",
      evmChainIdBigInt: 137n,
    }),
    solana: Object.freeze({
      chain: "solana",
      kind: "solana",
      nativeSymbol: "SOL",
      defaultCoingeckoId: "solana",
      nativeScale: 9,
    }),
  });

const CHAIN_ALIAS_MAP: Readonly<Record<string, CryptoChain>> = Object.freeze({
  btc: "bitcoin",
  bitcoin: "bitcoin",
  eth: "ethereum",
  ethereum: "ethereum",
  base: "base",
  arb: "arbitrum",
  arbitrum: "arbitrum",
  pol: "polygon",
  matic: "polygon",
  polygon: "polygon",
  sol: "solana",
  solana: "solana",
});

const SYMBOL_TO_CHAIN_DEFAULTS: Readonly<
  Record<
    string,
    {
      readonly chain: CryptoManualChain;
      readonly coingeckoId: string;
      readonly name: string;
      readonly scale: number;
    }
  >
> = Object.freeze({
  BTC: { chain: "bitcoin", coingeckoId: "bitcoin", name: "Bitcoin", scale: 8 },
  XBT: { chain: "bitcoin", coingeckoId: "bitcoin", name: "Bitcoin", scale: 8 },
  ETH: { chain: "ethereum", coingeckoId: "ethereum", name: "Ethereum", scale: 18 },
  SOL: { chain: "solana", coingeckoId: "solana", name: "Solana", scale: 9 },
  POL: {
    chain: "polygon",
    coingeckoId: "polygon-ecosystem-token",
    name: "Polygon",
    scale: 18,
  },
  MATIC: {
    chain: "polygon",
    coingeckoId: "polygon-ecosystem-token",
    name: "Polygon",
    scale: 18,
  },
  USDT: { chain: "ethereum", coingeckoId: "tether", name: "Tether", scale: 8 },
  USDC: { chain: "ethereum", coingeckoId: "usd-coin", name: "USD Coin", scale: 8 },
});

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_INDEX: ReadonlyMap<string, number> = new Map(
  [...BASE58_ALPHABET].map((ch, idx) => [ch, idx]),
);

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_INDEX: ReadonlyMap<string, number> = new Map(
  [...BECH32_CHARSET].map((ch, idx) => [ch, idx]),
);
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Bytes(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, hh] = [
      h[0]!,
      h[1]!,
      h[2]!,
      h[3]!,
      h[4]!,
      h[5]!,
      h[6]!,
      h[7]!,
    ];

    for (let i = 0; i < 64; i += 1) {
      const S1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i += 1) {
    outView.setUint32(i * 4, h[i]!, false);
  }
  return out;
}

function decodeBase58(raw: string): Uint8Array | null {
  if (raw.length === 0 || raw.length > 256) return null;
  const bytes: number[] = [0];
  for (let i = 0; i < raw.length; i += 1) {
    const val = BASE58_INDEX.get(raw[i]!);
    if (val === undefined) return null;
    let carry = val;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (let i = 0; i < raw.length && raw[i] === "1"; i += 1) {
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
}

function decodeBase58Check(
  raw: string,
): { readonly version: number; readonly payload: Uint8Array } | null {
  const decoded = decodeBase58(raw);
  if (!decoded || decoded.length < 5) return null;
  const body = decoded.subarray(0, decoded.length - 4);
  const checksum = decoded.subarray(decoded.length - 4);
  const hash = sha256Bytes(sha256Bytes(body));
  for (let i = 0; i < 4; i += 1) {
    if (checksum[i] !== hash[i]) return null;
  }
  return {
    version: body[0]!,
    payload: body.subarray(1),
  };
}

function bech32Polymod(values: readonly number[]): number {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i += 1) {
      if ((top >>> i) & 1) {
        chk ^= GEN[i]!;
      }
    }
  }
  return chk >>> 0;
}

function bech32HrpExpand(hrp: string): number[] {
  const ret: number[] = [];
  for (let i = 0; i < hrp.length; i += 1) {
    ret.push(hrp.charCodeAt(i) >>> 5);
  }
  ret.push(0);
  for (let i = 0; i < hrp.length; i += 1) {
    ret.push(hrp.charCodeAt(i) & 31);
  }
  return ret;
}

function convertBits(
  data: readonly number[],
  fromBits: number,
  toBits: number,
  pad: boolean,
): Uint8Array | null {
  let acc = 0;
  let bits = 0;
  const ret: number[] = [];
  const maxv = (1 << toBits) - 1;
  for (const value of data) {
    if (value < 0 || value >> fromBits !== 0) return null;
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >>> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) ret.push((acc << (toBits - bits)) & maxv);
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
    return null;
  }
  return Uint8Array.from(ret);
}

function decodeSegwitAddress(
  raw: string,
): { readonly hrp: string; readonly version: number; readonly program: Uint8Array; readonly canonical: string } | null {
  if (raw.length < 8 || raw.length > 90) return null;
  let hasLower = false;
  let hasUpper = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 33 || code > 126) return null;
    if (code >= 97 && code <= 122) hasLower = true;
    if (code >= 65 && code <= 90) hasUpper = true;
  }
  if (hasLower && hasUpper) return null;

  const lower = raw.toLowerCase();
  const pos = lower.lastIndexOf("1");
  if (pos < 1 || pos + 7 > lower.length) return null;

  const hrp = lower.slice(0, pos);
  const dataPart = lower.slice(pos + 1);
  const values: number[] = [];
  for (let i = 0; i < dataPart.length; i += 1) {
    const idx = BECH32_INDEX.get(dataPart[i]!);
    if (idx === undefined) return null;
    values.push(idx);
  }

  const chk = bech32Polymod([...bech32HrpExpand(hrp), ...values]);
  const encoding =
    chk === BECH32_CONST ? "bech32" : chk === BECH32M_CONST ? "bech32m" : null;
  if (!encoding) return null;

  const payload = values.slice(0, -6);
  const version = payload[0]!;
  if (version > 16) return null;
  if (version === 0 && encoding !== "bech32") return null;
  if (version !== 0 && encoding !== "bech32m") return null;

  const program = convertBits(payload.slice(1), 5, 8, false);
  if (!program || program.length < 2 || program.length > 40) return null;
  if (version === 0 && program.length !== 20 && program.length !== 32) {
    return null;
  }
  if (version === 1 && program.length !== 32) {
    return null;
  }

  return { hrp, version, program, canonical: lower };
}

export type CryptoSecretKind =
  | "wif_private_key"
  | "hex_private_key"
  | "hd_private_key"
  | "mnemonic_seed_phrase"
  | "solana_secret_key"
  | "solana_json_keypair"
  | "keystore_json"
  | "labeled_secret";

export interface CryptoSecretDetection {
  readonly kind: CryptoSecretKind;
}

const WIF_REGEX = /^(?:[59][1-9A-HJ-NP-Za-km-z]{50}|[KLc][1-9A-HJ-NP-Za-km-z]{51})$/;
const EMBEDDED_WIF_REGEX =
  /(?<![1-9A-HJ-NP-Za-km-z])(?:[59][1-9A-HJ-NP-Za-km-z]{50}|[KLc][1-9A-HJ-NP-Za-km-z]{51})(?![1-9A-HJ-NP-Za-km-z])/;
const HEX_64_OR_128_REGEX = /^(?:0x)?(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{128})$/;
const EMBEDDED_HEX_64_OR_128_REGEX =
  /(?<![0-9a-fA-F])(?:0x)?(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{128})(?![0-9a-fA-F])/;
const HD_XPRV_REGEX =
  /^(?:xprv|yprv|zprv|tprv|uprv|vprv|Ltpv|Mtpv)[1-9A-HJ-NP-Za-km-z]{20,140}$/;
const EMBEDDED_HD_XPRV_REGEX =
  /(?<![1-9A-HJ-NP-Za-km-z])(?:xprv|yprv|zprv|tprv|uprv|vprv|Ltpv|Mtpv)[1-9A-HJ-NP-Za-km-z]{20,140}(?![1-9A-HJ-NP-Za-km-z])/;
const EMBEDDED_B58_WIF_CANDIDATE_REGEX =
  /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{50,53}(?![1-9A-HJ-NP-Za-km-z])/g;
const EMBEDDED_SOLANA_SECRET_REGEX =
  /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{80,96}(?![1-9A-HJ-NP-Za-km-z])/g;
const EMBEDDED_JSON_BYTE_ARRAY_REGEX =
  /\[(?:\s*\d{1,3}\s*,){15,127}\s*\d{1,3}\s*\]/g;
const EMBEDDED_KEYSTORE_JSON_REGEX =
  /\{[\s\S]*?(?:"(?:ciphertext|privatekey|mnemonic)"|"crypto"[\s\S]*?"(?:cipher|kdf|mac)")[\s\S]*?\}/i;
const LABELED_SECRET_REGEX =
  /(?:^|[\s,{;])(?:private[_ ]?key|priv[_ ]?key|secret[_ ]?key|seed[_ ]?phrase|mnemonic|xprv|wif)\s*[:=]/i;
const BIP39_WORD_COUNTS = new Set([12, 15, 18, 21, 24]);

function isJsonByteArraySecret(trimmed: string): boolean {
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return false;
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return false;
  const parts = inner.split(",").map((s) => s.trim());
  if (parts.length < 16 || parts.length > 128) return false;
  return parts.every((p) => {
    if (!/^\d{1,3}$/.test(p)) return false;
    const n = Number.parseInt(p, 10);
    return n >= 0 && n <= 255;
  });
}

function isEthereumKeystoreJson(trimmed: string): boolean {
  if (trimmed.startsWith("{")) {
    const lower = trimmed.toLowerCase();
    if (
      lower.includes('"ciphertext"') ||
      (lower.includes('"crypto"') &&
        (lower.includes('"cipher"') ||
          lower.includes('"kdf"') ||
          lower.includes('"mac"'))) ||
      lower.includes('"privatekey"') ||
      lower.includes('"mnemonic"')
    ) {
      return true;
    }
  }
  return EMBEDDED_KEYSTORE_JSON_REGEX.test(trimmed);
}

function hasEmbeddedJsonByteArraySecret(raw: string): boolean {
  EMBEDDED_JSON_BYTE_ARRAY_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EMBEDDED_JSON_BYTE_ARRAY_REGEX.exec(raw)) !== null) {
    if (isJsonByteArraySecret(m[0])) {
      return true;
    }
  }
  return false;
}

function extractMnemonicCandidateTokens(trimmed: string): string[] {
  const withoutNumbers = trimmed
    .replace(/(?:^|\s)\d{1,2}[.):\-]\s*/g, " ")
    .replace(/[,;\r\n\t]+/g, " ")
    .trim();
  if (withoutNumbers.length === 0) return [];
  return withoutNumbers.split(/\s+/);
}

function isMnemonicPhrase(
  trimmed: string,
  mode: "address" | "prose",
): boolean {
  const tokens = extractMnemonicCandidateTokens(trimmed);
  if (!BIP39_WORD_COUNTS.has(tokens.length)) {
    return false;
  }
  if (mode === "address") {
    return tokens.every((w) => /^[a-zA-Z]{2,16}$/.test(w));
  }
  return tokens.every((w) => /^[a-z]{3,8}$/.test(w));
}

function hasEmbeddedMnemonicSequence(raw: string): boolean {
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const normalized = line.replace(/(?:^|\s)\d{1,2}[.):\-]\s+/g, " ");
    const rawTokens = normalized.split(/\s+/).filter(Boolean);
    let consecutive = 0;
    for (const rawTok of rawTokens) {
      // Allow a CSV-comma or opening quote/paren immediately preceding the first word of a seed run
      const commaIdx = rawTok.lastIndexOf(",");
      if (commaIdx !== -1 && commaIdx < rawTok.length - 1) {
        const afterComma = rawTok
          .slice(commaIdx + 1)
          .replace(/^["'(]+|[.,;"')]+$/g, "");
        if (/^[a-z]{3,8}$/.test(afterComma)) {
          consecutive = 1;
        } else {
          consecutive = 0;
        }
        continue;
      }
      const cleaned = rawTok.replace(/^["'(]+|[.,;"')]+$/g, "");
      if (/^[a-z]{3,8}$/.test(cleaned)) {
        consecutive += 1;
        if (consecutive >= 12) {
          return true;
        }
      } else {
        consecutive = 0;
      }
    }
  }
  return false;
}

/**
 * Detects private keys, HD xprv keys, WIFs, BIP-39 mnemonic seeds, Solana secret
 * keypairs, and keystore JSON strictly before any RPC call, persistence, or logging.
 */
export function detectCryptoSecretInput(
  raw: string,
  options: { readonly mode?: "address" | "prose" } = {},
): CryptoSecretDetection | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const mode = options.mode ?? "address";

  if (isEthereumKeystoreJson(trimmed)) {
    return { kind: "keystore_json" };
  }
  if (
    isJsonByteArraySecret(trimmed) ||
    hasEmbeddedJsonByteArraySecret(trimmed)
  ) {
    return { kind: "solana_json_keypair" };
  }
  if (HD_XPRV_REGEX.test(trimmed) || EMBEDDED_HD_XPRV_REGEX.test(trimmed)) {
    return { kind: "hd_private_key" };
  }
  if (WIF_REGEX.test(trimmed) || EMBEDDED_WIF_REGEX.test(trimmed)) {
    return { kind: "wif_private_key" };
  }
  EMBEDDED_B58_WIF_CANDIDATE_REGEX.lastIndex = 0;
  let wifMatch: RegExpExecArray | null;
  while ((wifMatch = EMBEDDED_B58_WIF_CANDIDATE_REGEX.exec(trimmed)) !== null) {
    const b58Check = decodeBase58Check(wifMatch[0]);
    if (
      b58Check &&
      (b58Check.version === 0x80 || b58Check.version === 0xef) &&
      (b58Check.payload.length === 32 || b58Check.payload.length === 33)
    ) {
      return { kind: "wif_private_key" };
    }
  }
  if (
    HEX_64_OR_128_REGEX.test(trimmed) ||
    EMBEDDED_HEX_64_OR_128_REGEX.test(trimmed)
  ) {
    return { kind: "hex_private_key" };
  }
  EMBEDDED_SOLANA_SECRET_REGEX.lastIndex = 0;
  let solMatch: RegExpExecArray | null;
  while ((solMatch = EMBEDDED_SOLANA_SECRET_REGEX.exec(trimmed)) !== null) {
    const b58Raw = decodeBase58(solMatch[0]);
    if (b58Raw && b58Raw.length === 64) {
      return { kind: "solana_secret_key" };
    }
  }
  if (
    isMnemonicPhrase(trimmed, mode) ||
    (mode === "prose" && hasEmbeddedMnemonicSequence(trimmed))
  ) {
    return { kind: "mnemonic_seed_phrase" };
  }
  if (LABELED_SECRET_REGEX.test(trimmed)) {
    return { kind: "labeled_secret" };
  }

  if (mode === "address") {
    // Also catch embedded secret tokens inside multi-token address paste
    const parts = trimmed.split(/[\s,;]+/).filter(Boolean);
    if (parts.length > 1) {
      for (const part of parts) {
        if (WIF_REGEX.test(part)) {
          return { kind: "wif_private_key" };
        }
        if (HD_XPRV_REGEX.test(part)) {
          return { kind: "hd_private_key" };
        }
        if (HEX_64_OR_128_REGEX.test(part)) {
          return { kind: "hex_private_key" };
        }
        const part58 = decodeBase58(part);
        if (part58 && part58.length === 64) {
          return { kind: "solana_secret_key" };
        }
      }
    }
  }

  return null;
}

export function assertNoCryptoSecretsInText(
  raw: string,
  field = "input",
  mode: "address" | "prose" = "prose",
): void {
  const found = detectCryptoSecretInput(raw, { mode });
  if (found) {
    throw new ValidationError(
      `Private keys, seed phrases, and secret keystores are strictly forbidden in ${field}`,
      {
        code: "CRYPTO_SECRET_FORBIDDEN",
        details: { field, kind: found.kind },
      },
    );
  }
}

/**
 * Masks any crypto secret patterns inside loggable URLs or error text without
 * ever emitting raw secret substrings.
 */
export function maskCryptoSecretsInText(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  if (detectCryptoSecretInput(raw, { mode: "prose" }) !== null) {
    return "[REDACTED]";
  }
  return raw
    .replace(
      /\b(?:xprv|yprv|zprv|tprv|uprv|vprv|Ltpv|Mtpv)[1-9A-HJ-NP-Za-km-z]{20,140}\b/g,
      "[REDACTED]",
    )
    .replace(
      /\b(?:0x)?(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{128})\b/g,
      "[REDACTED]",
    )
    .replace(
      /\b(?:[59][1-9A-HJ-NP-Za-km-z]{50}|[KLc][1-9A-HJ-NP-Za-km-z]{51})\b/g,
      "[REDACTED]",
    )
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{84,92}\b/g, (candidate) => {
      const dec = decodeBase58(candidate);
      return dec && dec.length === 64 ? "[REDACTED]" : candidate;
    })
    .replace(/\[(?:\s*\d{1,3}\s*,){15,127}\s*\d{1,3}\s*\]/g, "[REDACTED]")
    .replace(/\b(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\b/g, (seq) =>
      isMnemonicPhrase(seq, "prose") ? "[REDACTED]" : seq,
    );
}

export function normalizeCryptoChain(rawChain: string): CryptoChain {
  if (typeof rawChain !== "string" || rawChain.trim().length === 0) {
    throw new ValidationError("Crypto chain must be a non-empty string", {
      code: "UNSUPPORTED_CRYPTO_CHAIN",
    });
  }
  const normalized = rawChain.trim().toLowerCase();
  const mapped = CHAIN_ALIAS_MAP[normalized];
  if (!mapped) {
    throw new ValidationError(
      `Unsupported crypto chain; supported: ${CRYPTO_CHAINS.join(", ")}`,
      { code: "UNSUPPORTED_CRYPTO_CHAIN" },
    );
  }
  return mapped;
}

export function normalizeCryptoManualChain(rawChain: string): CryptoManualChain {
  if (typeof rawChain !== "string" || rawChain.trim().length === 0) {
    throw new ValidationError("Crypto chain must be a non-empty string", {
      code: "UNSUPPORTED_CRYPTO_CHAIN",
    });
  }
  const normalized = rawChain.trim().toLowerCase();
  if (normalized === "other") return "other";
  const mapped = CHAIN_ALIAS_MAP[normalized];
  if (!mapped) {
    throw new ValidationError(
      `Unsupported crypto chain; supported: ${CRYPTO_MANUAL_CHAINS.join(", ")}`,
      { code: "UNSUPPORTED_CRYPTO_CHAIN" },
    );
  }
  return mapped;
}

export interface ValidatedPublicCryptoAddress {
  readonly chain: CryptoChain;
  readonly address: string;
  readonly canonicalAddress: string;
  readonly coingeckoId: string;
  readonly nativeSymbol: string;
  readonly scale: number;
}

/**
 * Validates that `(chain, address)` represents a public watch-only mainnet address
 * and NEVER contains a private key, seed phrase, or keystore. Rejected raw inputs
 * are NEVER echoed in error messages or details.
 */
export function assertPublicCryptoAddress(
  rawChain: string,
  rawAddress: string,
): ValidatedPublicCryptoAddress {
  const chain = normalizeCryptoChain(rawChain);
  if (typeof rawAddress !== "string") {
    throw new ValidationError("Crypto public address must be a string", {
      code: "INVALID_CRYPTO_ADDRESS",
      details: { chain },
    });
  }

  const trimmed = rawAddress.trim();
  const secret = detectCryptoSecretInput(trimmed, { mode: "address" });
  if (secret) {
    throw new ValidationError(
      "Private keys, seed phrases, and keystores are strictly forbidden; enter a public address only",
      {
        code: "CRYPTO_SECRET_FORBIDDEN",
        details: { chain, kind: secret.kind },
      },
    );
  }

  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    throw new ValidationError(`Invalid public ${chain} address format`, {
      code: "INVALID_CRYPTO_ADDRESS",
      details: { chain },
    });
  }

  const meta = CRYPTO_CHAIN_META[chain];

  if (chain === "bitcoin") {
    if (trimmed.toLowerCase().startsWith("bc1")) {
      const segwit = decodeSegwitAddress(trimmed);
      if (!segwit || segwit.hrp !== "bc") {
        throw new ValidationError(
          "Invalid Bitcoin Bech32/Bech32m mainnet address",
          {
            code: "INVALID_CRYPTO_ADDRESS",
            details: { chain },
          },
        );
      }
      return {
        chain,
        address: segwit.canonical,
        canonicalAddress: segwit.canonical,
        coingeckoId: meta.defaultCoingeckoId,
        nativeSymbol: meta.nativeSymbol,
        scale: meta.nativeScale,
      };
    }

    const legacy = decodeBase58Check(trimmed);
    if (
      !legacy ||
      legacy.payload.length !== 20 ||
      (legacy.version !== 0x00 && legacy.version !== 0x05)
    ) {
      throw new ValidationError(
        "Invalid Bitcoin mainnet address (expected P2PKH 1..., P2SH 3..., or Bech32/Bech32m bc1...)",
        {
          code: "INVALID_CRYPTO_ADDRESS",
          details: { chain },
        },
      );
    }
    return {
      chain,
      address: trimmed,
      canonicalAddress: trimmed,
      coingeckoId: meta.defaultCoingeckoId,
      nativeSymbol: meta.nativeSymbol,
      scale: meta.nativeScale,
    };
  }

  if (meta.kind === "evm") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(trimmed)) {
      throw new ValidationError(
        `Invalid ${chain} EVM public address (expected 20-byte 0x40-hex address)`,
        {
          code: "INVALID_CRYPTO_ADDRESS",
          details: { chain },
        },
      );
    }
    return {
      chain,
      address: trimmed,
      canonicalAddress: trimmed.toLowerCase(),
      coingeckoId: meta.defaultCoingeckoId,
      nativeSymbol: meta.nativeSymbol,
      scale: meta.nativeScale,
    };
  }

  // Solana 32-byte Ed25519 Base58 public key
  const solBytes = decodeBase58(trimmed);
  if (!solBytes || solBytes.length !== 32) {
    throw new ValidationError(
      "Invalid Solana public address (expected 32-byte Base58 public key)",
      {
        code: "INVALID_CRYPTO_ADDRESS",
        details: { chain },
      },
    );
  }
  return {
    chain,
    address: trimmed,
    canonicalAddress: trimmed,
    coingeckoId: meta.defaultCoingeckoId,
    nativeSymbol: meta.nativeSymbol,
    scale: meta.nativeScale,
  };
}

const STRICT_POSITIVE_DECIMAL_RE = /^\+?(\d+)(?:\.(\d+))?$/;

/**
 * Parses a canonical decimal string into exact `Qty` (`scale` in `8..18`)
 * using pure `bigint` arithmetic without touching IEEE-754 `number`.
 */
export function parseCryptoDecimalQty(
  raw: string,
  options: {
    readonly minScale?: number;
    readonly maxScale?: number;
    readonly allowZero?: boolean;
  } = {},
): Qty {
  const minScale = options.minScale ?? 8;
  const maxScale = options.maxScale ?? MAX_INSTRUMENT_SCALE;
  const allowZero = options.allowZero ?? false;

  if (typeof raw !== "string") {
    throw new ValidationError("Crypto quantity must be a decimal string", {
      code: "INVALID_QUANTITY",
    });
  }
  const trimmed = raw.trim().replace(/,/g, ".");
  const m = STRICT_POSITIVE_DECIMAL_RE.exec(trimmed);
  if (!m) {
    throw new ValidationError(`Invalid decimal crypto quantity "${raw}"`, {
      code: "INVALID_QUANTITY",
    });
  }
  const intPart = m[1]!;
  const rawFrac = (m[2] ?? "").replace(/0+$/, "");
  if (rawFrac.length > maxScale) {
    throw new ValidationError(
      `Quantity fractional precision (${rawFrac.length}) exceeds maximum scale ${maxScale}`,
      { code: "INVALID_QUANTITY" },
    );
  }
  const scale = Math.max(minScale, rawFrac.length);
  const significantInt = intPart.replace(/^0+/, "") || "0";
  const digits = `${significantInt}${rawFrac.padEnd(scale, "0")}`;
  if (digits.length > 78) {
    throw new ValidationError("Quantity exceeds numeric(78,0) precision", {
      code: "NUMERIC_PRECISION_OVERFLOW",
    });
  }
  const atoms = BigInt(digits);
  if (!allowZero && atoms <= 0n) {
    throw new ValidationError("Crypto quantity must be strictly positive", {
      code: "INVALID_QUANTITY",
    });
  }
  return { atoms, scale };
}

function parseExactUnsignedDecimal(raw: string): {
  readonly digits: bigint;
  readonly fracDigits: number;
} {
  const trimmed = raw.trim().replace(/,/g, ".");
  const m = STRICT_POSITIVE_DECIMAL_RE.exec(trimmed);
  if (!m) {
    throw new ValidationError(`Invalid decimal price "${raw}"`, {
      code: "INVALID_AMOUNT",
    });
  }
  const intPart = m[1]!.replace(/^0+/, "") || "0";
  const fracPart = m[2] ?? "";
  const combined = `${intPart}${fracPart}`.replace(/^0+/, "") || "0";
  if (combined.length > 78) {
    throw new ValidationError("Price exceeds precision bounds", {
      code: "INVALID_AMOUNT",
    });
  }
  return {
    digits: BigInt(combined),
    fracDigits: fracPart.length,
  };
}

function computeGrossMinorFromUnitPrice(params: {
  readonly quantity: Qty;
  readonly unitPriceText: string;
  readonly quoteCurrency: SupportedCurrency;
}): bigint {
  const parsedPrice = parseExactUnsignedDecimal(params.unitPriceText);
  if (parsedPrice.digits === 0n) return 0n;
  const ccyScale = currencyScale(params.quoteCurrency);
  const numerator =
    params.quantity.atoms * parsedPrice.digits * 10n ** BigInt(ccyScale);
  const denominator = 10n ** BigInt(params.quantity.scale + parsedPrice.fracDigits);
  return assertPgBigInt(roundRatio(numerator, denominator), "exchange gross");
}

function parsePairToken(rawPair: string): {
  readonly baseSymbol: string;
  readonly quoteCurrency: string | null;
} {
  const trimmed = rawPair.trim().toUpperCase();
  if (trimmed.length === 0) {
    throw new ValidationError("Exchange CSV pair is required", {
      code: "INVALID_CRYPTO_PAIR",
    });
  }
  const sepMatch = /^([A-Z0-9]{1,16})[\/\-_]([A-Z]{3})$/.exec(trimmed);
  if (sepMatch) {
    return {
      baseSymbol: sepMatch[1]!,
      quoteCurrency: sepMatch[2]!,
    };
  }
  if (/^[A-Z0-9]{1,16}$/.test(trimmed)) {
    return { baseSymbol: trimmed, quoteCurrency: null };
  }
  throw new ValidationError(`Invalid crypto pair "${rawPair}"`, {
    code: "INVALID_CRYPTO_PAIR",
  });
}

function normalizeExchangeKind(rawKind: string): TradeKind {
  const norm = normalizeBrokerHeaderCell(rawKind);
  if (norm === "buy" || norm === "kupno" || norm === "purchase") return "buy";
  if (norm === "sell" || norm === "sprzedaz" || norm === "sale") return "sell";
  if (norm === "deposit" || norm === "wplata" || norm === "receive")
    return "deposit";
  if (
    norm === "withdrawal" ||
    norm === "withdraw" ||
    norm === "wyplata" ||
    norm === "send"
  ) {
    return "withdrawal";
  }
  if (norm === "fee" || norm === "oplata" || norm === "prowizja") return "fee";
  throw new ValidationError(`Unsupported exchange CSV side/kind "${rawKind}"`, {
    code: "INVALID_TRADE_KIND",
  });
}

export interface ExchangeCsvOptions {
  readonly portfolioId?: Id;
  readonly defaultCurrency?: Currency;
}

export interface ParsedExchangeCsvEntry {
  readonly rowIndex: number;
  readonly trade: Trade;
  readonly chain: CryptoManualChain;
  readonly coingeckoId: string;
  readonly symbol: string;
  readonly tradeKind: "buy" | "sell" | "deposit" | "withdrawal" | "fee";
  readonly quantity: Qty;
  readonly costBasis: Money | null;
  readonly fee: Money | null;
  readonly acquiredAt: Instant;
  readonly taxDay: Day;
  readonly externalId: string | null;
  readonly notes: string | null;
}

export interface ParsedExchangeCsvResult {
  readonly trades: Trade[];
  readonly entries: ParsedExchangeCsvEntry[];
}

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export function inferCryptoAssetDefaults(
  rawSymbol: string,
  explicitChain?: string,
  explicitCoingeckoId?: string,
): {
  readonly symbol: string;
  readonly chain: CryptoManualChain;
  readonly coingeckoId: string;
  readonly name: string;
  readonly scale: number;
} {
  const symbol = rawSymbol.trim().toUpperCase();
  if (!/^[A-Z0-9._-]{1,32}$/.test(symbol)) {
    throw new ValidationError(`Invalid crypto symbol "${rawSymbol}"`, {
      code: "INVALID_INSTRUMENT",
    });
  }
  const known = SYMBOL_TO_CHAIN_DEFAULTS[symbol];
  const chain = explicitChain
    ? normalizeCryptoManualChain(explicitChain)
    : known?.chain ?? "other";

  let coingeckoId = explicitCoingeckoId?.trim().toLowerCase() ?? known?.coingeckoId;
  if (!coingeckoId && chain !== "other") {
    coingeckoId = CRYPTO_CHAIN_META[chain].defaultCoingeckoId;
  }
  if (!coingeckoId) {
    coingeckoId = symbol.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(coingeckoId) || coingeckoId.length > 56) {
    throw new ValidationError(
      `Invalid canonical CoinGecko id "${coingeckoId}"`,
      { code: "CRYPTO_CANONICAL_ID_REQUIRED" },
    );
  }
  const scale =
    known?.scale ??
    (chain !== "other" ? CRYPTO_CHAIN_META[chain].nativeScale : 8);
  return {
    symbol,
    chain,
    coingeckoId,
    name: known?.name ?? symbol,
    scale,
  };
}

/**
 * Parses an exchange CSV `Grid` into `Trade[]` and rich crypto manual-position entries.
 * Uses pure `bigint` / `Qty` math without floats and strictly rejects crypto/card secrets.
 */
export function parseExchangeCsv(
  grid: Grid,
  options: ExchangeCsvOptions = {},
): ParsedExchangeCsvResult {
  if (!Array.isArray(grid) || grid.length < 2) {
    throw new ValidationError(
      "Exchange CSV must contain a header row and at least one data row",
      { code: "INVALID_EXCHANGE_CSV" },
    );
  }

  for (let r = 0; r < grid.length; r += 1) {
    const row = grid[r]!;
    for (let c = 0; c < row.length; c += 1) {
      const cell = row[c] ?? "";
      assertNoCryptoSecretsInText(cell, `csv row ${r + 1}`, "address");
      if (!/^[+-]?\d+[.,]\d+$/.test(cell.trim())) {
        assertNoCardSecretsInText(cell, `csv row ${r + 1}`);
      }
    }
  }

  const headerRow = grid[0]!;
  const colIndexByName = new Map<string, number>();
  for (let c = 0; c < headerRow.length; c += 1) {
    const norm = normalizeBrokerHeaderCell(headerRow[c] ?? "");
    if (norm.length > 0 && !colIndexByName.has(norm)) {
      colIndexByName.set(norm, c);
    }
  }

  const findCol = (aliases: readonly string[]): number | null => {
    for (const a of aliases) {
      const idx = colIndexByName.get(normalizeBrokerHeaderCell(a));
      if (idx !== undefined) return idx;
    }
    return null;
  };

  const pairCol = findCol(["pair", "market", "symbol", "instrument", "asset", "para", "walor"]);
  const sideCol = findCol(["side", "kind", "type", "action", "strona", "typ"]);
  const qtyCol = findCol(["quantity", "qty", "amount", "size", "ilosc"]);
  const priceCol = findCol(["price", "unit_price", "rate", "cena", "kurs"]);
  const grossCol = findCol(["gross", "total", "value", "wartosc", "kwota"]);
  const feeCol = findCol(["fee", "commission", "oplata", "prowizja"]);
  const feeCcyCol = findCol(["fee_currency", "waluta_oplaty"]);
  const ccyCol = findCol(["currency", "quote_currency", "waluta"]);
  const timeCol = findCol([
    "timestamp",
    "time",
    "date",
    "occurred_at",
    "executed_at",
    "created_at",
    "czas",
    "data",
  ]);
  const taxDayCol = findCol(["tax_day", "settlement_day", "data_rozliczenia"]);
  const extIdCol = findCol(["external_id", "tx_id", "order_id", "id"]);
  const chainCol = findCol(["chain", "network", "siec"]);
  const coinIdCol = findCol(["coingecko_id", "coin_id"]);
  const notesCol = findCol(["notes", "comment", "uwagi"]);

  if (pairCol === null || qtyCol === null || timeCol === null) {
    throw new ValidationError(
      "Exchange CSV missing required columns: pair, quantity, and timestamp",
      { code: "MISSING_CSV_COLUMNS" },
    );
  }

  const portfolioId = options.portfolioId ?? UNBOUND_PORTFOLIO_ID;
  const trades: Trade[] = [];
  const entries: ParsedExchangeCsvEntry[] = [];

  for (let r = 1; r < grid.length; r += 1) {
    const row = grid[r]!;
    if (row.every((cell: string) => cell.trim().length === 0)) {
      continue;
    }

    const rowNumber = r + 1;
    const rawPair = (row[pairCol] ?? "").trim();
    if (CSV_FORMULA_PREFIX_RE.test(rawPair)) {
      throw new ValidationError(
        `Row ${rowNumber}: pair starts with disallowed formula prefix`,
        { code: "CSV_FORMULA_INJECTION_BLOCKED" },
      );
    }
    const { baseSymbol, quoteCurrency: pairQuote } = parsePairToken(rawPair);

    const rawKind = sideCol !== null ? (row[sideCol] ?? "").trim() : "buy";
    const tradeKind = normalizeExchangeKind(rawKind || "buy") as
      | "buy"
      | "sell"
      | "deposit"
      | "withdrawal"
      | "fee";

    const rawCcy = ccyCol !== null ? (row[ccyCol] ?? "").trim() : "";
    const resolvedCcyText =
      rawCcy || pairQuote || options.defaultCurrency || "";
    if (!resolvedCcyText) {
      throw new ValidationError(
        `Row ${rowNumber}: quote currency is required`,
        { code: "MISSING_CURRENCY" },
      );
    }
    const quoteCurrency = normalizeCurrency(resolvedCcyText);
    if (pairQuote && rawCcy && normalizeCurrency(rawCcy) !== normalizeCurrency(pairQuote)) {
      throw new ValidationError(
        `Row ${rowNumber}: currency "${rawCcy}" conflicts with pair quote currency "${pairQuote}"`,
        { code: "CURRENCY_MISMATCH" },
      );
    }

    const rawChain = chainCol !== null ? (row[chainCol] ?? "").trim() : "";
    const rawCoinId = coinIdCol !== null ? (row[coinIdCol] ?? "").trim() : "";
    const assetMeta = inferCryptoAssetDefaults(
      baseSymbol,
      rawChain || undefined,
      rawCoinId || undefined,
    );

    const rawQty = (row[qtyCol] ?? "").trim();
    const quantity = parseCryptoDecimalQty(rawQty, {
      minScale: Math.max(8, assetMeta.scale),
      maxScale: MAX_INSTRUMENT_SCALE,
      allowZero: tradeKind === "fee",
    });

    const rawTime = (row[timeCol] ?? "").trim();
    let parsedTime: ReturnType<typeof parseBrokerDateTime>;
    try {
      parsedTime = parseBrokerDateTime(rawTime, "auto");
    } catch {
      throw new ValidationError(
        `Row ${rowNumber}: invalid timestamp "${rawTime}"`,
        { code: "INVALID_INSTANT" },
      );
    }
    const occurredAt = parsedTime.instant;
    const taxDay =
      taxDayCol !== null && (row[taxDayCol] ?? "").trim().length > 0
        ? assertIsoDay((row[taxDayCol] ?? "").trim())
        : parsedTime.day;

    let gross: Money | null = null;
    const rawGross = grossCol !== null ? (row[grossCol] ?? "").trim() : "";
    const rawPrice = priceCol !== null ? (row[priceCol] ?? "").trim() : "";

    try {
      if (rawGross.length > 0) {
        const grossMinor = minor(rawGross.replace(/,/g, "."), quoteCurrency);
        if (grossMinor < 0n) {
          throw new ValidationError(
            `Row ${rowNumber}: gross / cost basis amount must be non-negative`,
            { code: "INVALID_AMOUNT" },
          );
        }
        gross = { minor: grossMinor, currency: quoteCurrency };
      } else if (rawPrice.length > 0) {
        const grossMinor = computeGrossMinorFromUnitPrice({
          quantity,
          unitPriceText: rawPrice,
          quoteCurrency,
        });
        gross = { minor: grossMinor, currency: quoteCurrency };
      } else if (tradeKind === "buy" || tradeKind === "sell") {
        throw new ValidationError(
          `Row ${rowNumber}: buy/sell row requires price or gross column`,
          { code: "MISSING_PRICE" },
        );
      }
    } catch (err) {
      if (err instanceof MoneyOverflowError) {
        throw new ValidationError(err.message, { code: "MONEY_OVERFLOW" });
      }
      throw err;
    }

    let fee: Money | null = null;
    const rawFee = feeCol !== null ? (row[feeCol] ?? "").trim() : "";
    if (rawFee.length > 0) {
      const feeCcyRaw =
        feeCcyCol !== null ? (row[feeCcyCol] ?? "").trim() : "";
      const feeCcy = normalizeCurrency(feeCcyRaw || quoteCurrency);
      const feeMinor = minor(rawFee.replace(/,/g, "."), feeCcy);
      if (feeMinor < 0n) {
        throw new ValidationError(
          `Row ${rowNumber}: fee amount must be non-negative`,
          { code: "INVALID_AMOUNT" },
        );
      }
      fee = { minor: feeMinor, currency: feeCcy };
    } else {
      fee = { minor: 0n, currency: quoteCurrency };
    }

    const rawExtId = extIdCol !== null ? (row[extIdCol] ?? "").trim() : "";
    if (rawExtId.length > 0 && CSV_FORMULA_PREFIX_RE.test(rawExtId)) {
      throw new ValidationError(
        `Row ${rowNumber}: external_id starts with disallowed formula prefix`,
        { code: "CSV_FORMULA_INJECTION_BLOCKED" },
      );
    }
    const externalId = rawExtId.length > 0 ? rawExtId.slice(0, 256) : null;

    const rawNotes = notesCol !== null ? (row[notesCol] ?? "").trim() : "";
    const notes = rawNotes.length > 0 ? rawNotes.slice(0, 500) : null;

    const trade: Trade = {
      portfolioId,
      instrument: {
        symbol: assetMeta.symbol,
        name: assetMeta.name,
        kind: "crypto",
        mic: "CRYPTO",
        currency: quoteCurrency,
        scale: quantity.scale,
      },
      kind: tradeKind,
      occurredAt,
      sequence: entries.length,
      taxDay,
      quantity,
      gross,
      fee,
      externalId,
    };

    trades.push(trade);
    entries.push({
      rowIndex: rowNumber,
      trade,
      chain: assetMeta.chain,
      coingeckoId: assetMeta.coingeckoId,
      symbol: assetMeta.symbol,
      tradeKind,
      quantity,
      costBasis: gross,
      fee,
      acquiredAt: occurredAt,
      taxDay,
      externalId,
      notes,
    });
  }

  if (entries.length === 0) {
    throw new ValidationError("Exchange CSV contains no non-empty data rows", {
      code: "EMPTY_EXCHANGE_CSV",
    });
  }

  return { trades, entries };
}

export function exchangeRows(
  grid: Grid,
  options: ExchangeCsvOptions = {},
): Trade[] {
  return parseExchangeCsv(grid, options).trades;
}

export interface CryptoManualHoldingInput {
  readonly scopeId: Id;
  readonly chain: CryptoManualChain;
  readonly coingeckoId: string;
  readonly symbol: string;
  readonly tradeKind: "buy" | "sell" | "deposit" | "withdrawal" | "fee";
  readonly quantity: Qty;
}

export interface CryptoObservedAddressInput {
  readonly id: Id;
  readonly scopeId: Id;
  readonly chain: CryptoChain;
  readonly coingeckoId: string;
  readonly symbol: string;
  readonly latestQuantity: Qty | null;
  readonly latestObservedAt: Instant | null;
}

export interface CryptoReconciliationDecisionInput {
  readonly scopeId: Id;
  readonly chain: CryptoChain;
  readonly coingeckoId: string;
  readonly choice: CryptoReconciliationChoice;
  readonly manualAtoms: bigint;
  readonly observedAtoms: bigint;
  readonly scale: number;
  readonly reconciledAt: Instant;
  readonly note: string | null;
}

export type CryptoReconciliationStatus =
  | "aligned"
  | "conflict"
  | "resolved"
  | "manual_only"
  | "pending_observation";

export interface CryptoAssetReconciliation {
  readonly scopeId: Id;
  readonly chain: CryptoManualChain;
  readonly coingeckoId: string;
  readonly symbol: string;
  readonly scale: number;
  readonly manualAtoms: bigint;
  readonly observedAtoms: bigint | null;
  readonly deltaAtoms: bigint;
  readonly status: CryptoReconciliationStatus;
  readonly requiresReconciliation: boolean;
  readonly choice: CryptoReconciliationChoice | null;
  readonly reconciledAt: Instant | null;
  readonly note: string | null;
  readonly latestObservedAt: Instant | null;
  readonly observedAddressCount: number;
  readonly manualPositionCount: number;
}

function scaleAtoms(atoms: bigint, fromScale: number, toScale: number): bigint {
  if (fromScale === toScale) return atoms;
  if (fromScale < toScale) {
    return atoms * 10n ** BigInt(toScale - fromScale);
  }
  return atoms / 10n ** BigInt(fromScale - toScale);
}

/**
 * Computes manual vs observed RPC crypto balance reconciliation per `(scopeId, chain, coingeckoId)`.
 * Keeps manual holdings and observed public-address balances strictly separate, emitting an
 * explicit `conflict` with exact `deltaAtoms` whenever they diverge without an up-to-date
 * user reconciliation decision matching both current totals.
 */
export function reconcileCryptoBalances(params: {
  readonly manualPositions: readonly CryptoManualHoldingInput[];
  readonly observedAddresses: readonly CryptoObservedAddressInput[];
  readonly decisions: readonly CryptoReconciliationDecisionInput[];
}): CryptoAssetReconciliation[] {
  interface Bucket {
    readonly scopeId: Id;
    readonly chain: CryptoManualChain;
    readonly coingeckoId: string;
    symbol: string;
    scale: number;
    readonly manualItems: CryptoManualHoldingInput[];
    readonly observedItems: CryptoObservedAddressInput[];
  }

  const buckets = new Map<string, Bucket>();
  const keyOf = (scopeId: Id, chain: string, coingeckoId: string) =>
    `${scopeId}::${chain}::${coingeckoId}`;

  const getBucket = (
    scopeId: Id,
    chain: CryptoManualChain,
    coingeckoId: string,
    symbol: string,
    scale: number,
  ): Bucket => {
    const k = keyOf(scopeId, chain, coingeckoId);
    let b = buckets.get(k);
    if (!b) {
      b = {
        scopeId,
        chain,
        coingeckoId,
        symbol,
        scale,
        manualItems: [],
        observedItems: [],
      };
      buckets.set(k, b);
    } else if (scale > b.scale) {
      b.scale = scale;
    }
    return b;
  };

  for (const m of params.manualPositions) {
    const b = getBucket(
      m.scopeId,
      m.chain,
      m.coingeckoId,
      m.symbol,
      m.quantity.scale,
    );
    b.manualItems.push(m);
  }

  for (const obs of params.observedAddresses) {
    const s =
      obs.latestQuantity?.scale ?? CRYPTO_CHAIN_META[obs.chain].nativeScale;
    const b = getBucket(obs.scopeId, obs.chain, obs.coingeckoId, obs.symbol, s);
    b.observedItems.push(obs);
  }

  const decisionByKey = new Map<string, CryptoReconciliationDecisionInput>();
  for (const d of params.decisions) {
    const k = keyOf(d.scopeId, d.chain, d.coingeckoId);
    const prev = decisionByKey.get(k);
    if (!prev || d.reconciledAt >= prev.reconciledAt) {
      decisionByKey.set(k, d);
    }
  }

  const out: CryptoAssetReconciliation[] = [];
  for (const [k, b] of buckets.entries()) {
    let manualAtoms = 0n;
    for (const m of b.manualItems) {
      const scaled = scaleAtoms(m.quantity.atoms, m.quantity.scale, b.scale);
      if (m.tradeKind === "buy" || m.tradeKind === "deposit") {
        manualAtoms += scaled;
      } else if (m.tradeKind === "sell" || m.tradeKind === "withdrawal") {
        manualAtoms -= scaled;
      }
    }

    const observedCount = b.observedItems.length;
    let hasAnyObservation = false;
    let observedAtomsSum = 0n;
    let latestObservedAt: Instant | null = null;
    for (const obs of b.observedItems) {
      if (obs.latestQuantity !== null && obs.latestObservedAt !== null) {
        hasAnyObservation = true;
        observedAtomsSum += scaleAtoms(
          obs.latestQuantity.atoms,
          obs.latestQuantity.scale,
          b.scale,
        );
        if (
          latestObservedAt === null ||
          obs.latestObservedAt > latestObservedAt
        ) {
          latestObservedAt = obs.latestObservedAt;
        }
      }
    }

    const observedAtoms = hasAnyObservation ? observedAtomsSum : null;
    const deltaAtoms =
      observedAtoms !== null ? observedAtoms - manualAtoms : 0n;

    let status: CryptoReconciliationStatus;
    let requiresReconciliation = false;
    let choice: CryptoReconciliationChoice | null = null;
    let reconciledAt: Instant | null = null;
    let note: string | null = null;

    if (observedCount === 0) {
      status = "manual_only";
    } else if (!hasAnyObservation) {
      status = "pending_observation";
    } else if (deltaAtoms === 0n) {
      status = "aligned";
    } else {
      const dec = decisionByKey.get(k);
      if (dec) {
        const decManual = scaleAtoms(dec.manualAtoms, dec.scale, b.scale);
        const decObserved = scaleAtoms(dec.observedAtoms, dec.scale, b.scale);
        if (decManual === manualAtoms && decObserved === observedAtoms) {
          status = "resolved";
          choice = dec.choice;
          reconciledAt = dec.reconciledAt;
          note = dec.note;
        } else {
          status = "conflict";
          requiresReconciliation = true;
        }
      } else {
        status = "conflict";
        requiresReconciliation = true;
      }
    }

    out.push({
      scopeId: b.scopeId,
      chain: b.chain,
      coingeckoId: b.coingeckoId,
      symbol: b.symbol,
      scale: b.scale,
      manualAtoms,
      observedAtoms,
      deltaAtoms,
      status,
      requiresReconciliation,
      choice,
      reconciledAt,
      note,
      latestObservedAt,
      observedAddressCount: observedCount,
      manualPositionCount: b.manualItems.length,
    });
  }

  return out.sort((a, b) =>
    `${a.scopeId}:${a.chain}:${a.coingeckoId}`.localeCompare(
      `${b.scopeId}:${b.chain}:${b.coingeckoId}`,
    ),
  );
}

/**
 * Converts a `Qty` asset balance into exact minor units of `currency` using a
 * rational `Ratio` unit price without floating-point arithmetic.
 */
export function valueCryptoQtyAtQuote(
  quantity: Qty,
  quoteValue: Ratio,
  currency: Currency,
): Money {
  const ccy = normalizeCurrency(currency);
  const ccyScale = currencyScale(ccy);
  const numerator =
    quantity.atoms * quoteValue.n * 10n ** BigInt(ccyScale);
  const denominator = quoteValue.d * 10n ** BigInt(quantity.scale);
  return {
    minor: assertPgBigInt(roundRatio(numerator, denominator), "crypto valuation"),
    currency: ccy,
  };
}
