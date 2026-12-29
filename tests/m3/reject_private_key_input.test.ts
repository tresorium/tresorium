import crypto from "node:crypto";
import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildCryptoOverviewQueryParams,
  formatQuoteDecimalPrice,
} from "../../apps/web/src/features/cryptoQuoteUtils.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  CryptoOverviewResponseSchema,
  MarketQuoteDtoSchema,
} from "../../packages/contracts/src/http.js";
import { buildOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import {
  type Ctx,
  type Currency,
  type Day,
  type Id,
  type Instant,
  type PriceProvider,
  type Quote,
  ValidationError,
} from "../../packages/core/src/index.js";
import {
  assertPublicCryptoAddress,
  detectCryptoSecretInput,
  exchangeRows,
  reconcileCryptoBalances,
} from "../../packages/core/src/wealth/crypto.js";
import { migrate } from "../../packages/db/src/index.js";
import { readGrid } from "../../packages/imports/src/grid.js";
import { currentBalance, type WalletBalanceOptions } from "../../packages/providers/src/wallets.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

function extractSetCookies(
  raw: string | string[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
    const first = entry.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    map.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return map;
}

function toCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

const VALID_BTC_P2PKH = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa";
const VALID_BTC_P2SH = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";
const VALID_BTC_BECH32 = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const VALID_BTC_TAPROOT =
  "bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297";
const TESTNET_BTC_BECH32 = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";

const VALID_EVM_ADDRESS = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
const VALID_SOLANA_ADDRESS = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

const REJECTED_SECRETS = [
  {
    name: "BTC WIF uncompressed (5...)",
    chain: "bitcoin",
    input: "5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ",
    expectedKind: "wif_private_key",
  },
  {
    name: "BTC WIF compressed (K...)",
    chain: "bitcoin",
    input: "KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn",
    expectedKind: "wif_private_key",
  },
  {
    name: "BTC WIF compressed (L...)",
    chain: "bitcoin",
    input: "L1aW4aubDFB7yfras2S1mN3bqg9nwySY8nkoLmJebSLD5BWv3ENZ",
    expectedKind: "wif_private_key",
  },
  {
    name: "BTC testnet WIF (c...)",
    chain: "bitcoin",
    input: "cNJFgo1driFnPcBdBX8BrJrpxchBWXwXCvNH5SoSkdcF6JXXwHMm",
    expectedKind: "wif_private_key",
  },
  {
    name: "64-hex raw private key with 0x prefix",
    chain: "ethereum",
    input: "0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318",
    expectedKind: "hex_private_key",
  },
  {
    name: "64-hex raw private key without 0x prefix",
    chain: "base",
    input: "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318",
    expectedKind: "hex_private_key",
  },
  {
    name: "HD extended private key xprv",
    chain: "bitcoin",
    input:
      "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi",
    expectedKind: "hd_private_key",
  },
  {
    name: "HD extended private key zprv",
    chain: "bitcoin",
    input:
      "zprvAdG4iTXWBoARxkkzNpNh8r6Qag3irQB8PzEMkAFeTRXxHpb7t9R4cS6vN8K65cE5J9vM2y7uR4mN8qY2pL6x9W3zB5vK7nQ8tS1uM4yH2aV",
    expectedKind: "hd_private_key",
  },
  {
    name: "12-word BIP-39 mnemonic seed phrase",
    chain: "ethereum",
    input:
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    expectedKind: "mnemonic_seed_phrase",
  },
  {
    name: "24-word BIP-39 mnemonic seed phrase",
    chain: "solana",
    input:
      "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title",
    expectedKind: "mnemonic_seed_phrase",
  },
  {
    name: "Solana 64-byte Base58 secret keypair",
    chain: "solana",
    input:
      "6u792QwLnbAXC18ruuGJhG6k6goQ17uy7dbd6kwMzvqVtEzCMRQ8ogFQ8Qa7etArhg52a5Rggm6JVemzFPZev6P",
    expectedKind: "solana_secret_key",
  },
  {
    name: "Solana JSON byte-array secret keypair",
    chain: "solana",
    input: `[${Array.from({ length: 64 }, (_, i) => (i * 11 + 3) % 256).join(",")}]`,
    expectedKind: "solana_json_keypair",
  },
  {
    name: "Ethereum keystore JSON",
    chain: "ethereum",
    input: JSON.stringify({
      version: 3,
      id: "e13f22b4-1234-4567-8901-abcdefabcdef",
      address: "d8da6bf26964af9d7eed9e03e53415d37aa96045",
      crypto: {
        ciphertext: "9d5a0123456789abcdef",
        cipher: "aes-128-ctr",
      },
    }),
    expectedKind: "keystore_json",
  },
] as const;

describe("M3-08 · reject_private_key_input: secret guard, public-address spot RPCs, exchange CSV & manual vs observed reconciliation", () => {
  it("computes exact BTC satoshis (1500 - 400 -> 1100n), preserves 1n wei & 1n lamport, and validates EVM chainId", async () => {
    const fixedNow = "2026-03-15T12:30:00.000Z";

    // 1. Bitcoin Esplora: chain_stats 1500 - 400 -> 1100n sat @ scale 8 (mempool_stats ignored!)
    const btcUrls: string[] = [];
    const btcFetch: typeof fetch = async (input) => {
      btcUrls.push(String(input));
      return new Response(
        JSON.stringify({
          address: VALID_BTC_BECH32,
          chain_stats: {
            funded_txo_count: 2,
            funded_txo_sum: 1500,
            spent_txo_count: 1,
            spent_txo_sum: 400,
            tx_count: 3,
          },
          mempool_stats: {
            funded_txo_count: 1,
            funded_txo_sum: 999999,
            spent_txo_count: 0,
            spent_txo_sum: 0,
            tx_count: 1,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const btcBalance = await currentBalance("btc", VALID_BTC_BECH32, {
      fetchImpl: btcFetch,
      now: () => fixedNow,
    });
    expect(btcBalance.quantity.atoms).toBe(1100n);
    expect(btcBalance.quantity.scale).toBe(8);
    expect(btcBalance.observedAt).toBe(fixedNow);
    expect(btcUrls).toEqual([
      `https://blockstream.info/api/address/${VALID_BTC_BECH32}`,
    ]);

    // P2PKH, P2SH, and Taproot Bech32m are also accepted cleanly
    for (const addr of [VALID_BTC_P2PKH, VALID_BTC_P2SH, VALID_BTC_TAPROOT]) {
      const checked = assertPublicCryptoAddress("bitcoin", addr);
      expect(checked.chain).toBe("bitcoin");
    }

    // 2. EVM: Ethereum, Base, Arbitrum, Polygon verify eth_chainId BEFORE eth_getBalance and preserve 1n wei
    const evmCases: Array<{
      readonly chain: string;
      readonly expectedChainIdHex: string;
      readonly balanceHex: string;
      readonly expectedAtoms: bigint;
    }> = [
      {
        chain: "ethereum",
        expectedChainIdHex: "0x1",
        balanceHex: "0x1",
        expectedAtoms: 1n,
      },
      {
        chain: "base",
        expectedChainIdHex: "0x2105",
        balanceHex: "0x1",
        expectedAtoms: 1n,
      },
      {
        chain: "arbitrum",
        expectedChainIdHex: "0xa4b1",
        balanceHex: "0x152d02c7e14af6800000", // 100,000 ETH > MAX_SAFE_INTEGER!
        expectedAtoms: 100000n * 10n ** 18n,
      },
      {
        chain: "polygon",
        expectedChainIdHex: "0x89",
        balanceHex: "0xde0b6b3a7640000", // 1 POL
        expectedAtoms: 10n ** 18n,
      },
    ];

    for (const c of evmCases) {
      const methodsCalled: string[] = [];
      const evmFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id: number;
          method: string;
          params?: unknown[];
        };
        methodsCalled.push(body.method);
        if (body.method === "eth_chainId") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: c.expectedChainIdHex }),
            { status: 200 },
          );
        }
        if (body.method === "eth_getBalance") {
          expect(body.params).toEqual([VALID_EVM_ADDRESS, "latest"]);
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: c.balanceHex }),
            { status: 200 },
          );
        }
        throw new Error(`Unexpected EVM RPC method: ${body.method}`);
      };

      const res = await currentBalance(c.chain, VALID_EVM_ADDRESS, {
        fetchImpl: evmFetch,
        now: () => fixedNow,
      });
      expect(methodsCalled).toEqual(["eth_chainId", "eth_getBalance"]);
      expect(res.quantity.atoms).toBe(c.expectedAtoms);
      expect(res.quantity.scale).toBe(18);
      expect(res.observedAt).toBe(fixedNow);
    }

    // Chain ID mismatch on Arbitrum -> rejects BEFORE eth_getBalance
    const mismatchMethods: string[] = [];
    await expect(
      currentBalance("arbitrum", VALID_EVM_ADDRESS, {
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            id: number;
            method: string;
          };
          mismatchMethods.push(body.method);
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x1" }),
            { status: 200 },
          );
        },
      }),
    ).rejects.toMatchObject({ code: "RPC_CHAIN_MISMATCH" });
    expect(mismatchMethods).toEqual(["eth_chainId"]);

    // 3. Solana: getBalance with commitment="finalized", preserves 1n lamport and > MAX_SAFE_INTEGER lamports
    const solParams: unknown[] = [];
    const solFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: unknown[];
      };
      expect(body.method).toBe("getBalance");
      solParams.push(body.params);
      return new Response(
        '{"jsonrpc":"2.0","id":1,"result":{"context":{"slot":300000000},"value":1}}',
        { status: 200 },
      );
    };
    const solRes = await currentBalance("solana", VALID_SOLANA_ADDRESS, {
      fetchImpl: solFetch,
      now: () => fixedNow,
    });
    expect(solParams).toEqual([[VALID_SOLANA_ADDRESS, { commitment: "finalized" }]]);
    expect(solRes.quantity.atoms).toBe(1n);
    expect(solRes.quantity.scale).toBe(9);
    expect(solRes.observedAt).toBe(fixedNow);

    // Large lamport precision via lossless-json (> 2^53)
    const bigSolRes = await currentBalance("solana", VALID_SOLANA_ADDRESS, {
      fetchImpl: async () =>
        new Response(
          '{"jsonrpc":"2.0","id":1,"result":{"context":{"slot":300000001},"value":9007199254740995}}',
          { status: 200 },
        ),
      now: () => fixedNow,
    });
    expect(bigSolRes.quantity.atoms).toBe(9007199254740995n);
    expect(bigSolRes.quantity.scale).toBe(9);
  });

  it("rejects private keys, BIP-39 seed phrases, Solana secret keypairs, keystores, malformed addresses, and unsupported chains with rpcCalls === 0 and empty input log", async () => {
    let rpcCalls = 0;
    const rpcRequests: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      rpcCalls += 1;
      rpcRequests.push(String(input));
      throw new Error("RPC must NEVER be called for rejected inputs");
    };

    for (const vec of REJECTED_SECRETS) {
      const detected = detectCryptoSecretInput(vec.input);
      expect(detected, vec.name).not.toBeNull();
      expect(detected?.kind, vec.name).toBe(vec.expectedKind);

      let caught: unknown;
      try {
        await currentBalance(vec.chain, vec.input, { fetchImpl: mockFetch });
      } catch (err) {
        caught = err;
      }
      expect(caught, `${vec.name} should throw`).toBeInstanceOf(ValidationError);
      const valErr = caught as ValidationError;
      expect(valErr.code, vec.name).toBe("CRYPTO_SECRET_FORBIDDEN");
      expect(valErr.message).not.toContain(vec.input.slice(0, 12));
      expect(JSON.stringify(valErr.details ?? {})).not.toContain(
        vec.input.slice(0, 12),
      );
    }

    const invalidFormatOrChainVectors = [
      { chain: "bitcoin", address: TESTNET_BTC_BECH32, code: "INVALID_CRYPTO_ADDRESS" },
      {
        chain: "bitcoin",
        address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5", // bad bech32 checksum
        code: "INVALID_CRYPTO_ADDRESS",
      },
      { chain: "ethereum", address: "0x1234", code: "INVALID_CRYPTO_ADDRESS" },
      { chain: "ethereum", address: VALID_BTC_BECH32, code: "INVALID_CRYPTO_ADDRESS" },
      { chain: "solana", address: "111111", code: "INVALID_CRYPTO_ADDRESS" },
      { chain: "dogecoin", address: "DH5yaieqoZN36fDVciNyRueRGvGLR3mr7L", code: "UNSUPPORTED_CRYPTO_CHAIN" },
      { chain: "tron", address: "TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL", code: "UNSUPPORTED_CRYPTO_CHAIN" },
    ] as const;

    for (const vec of invalidFormatOrChainVectors) {
      let caught: unknown;
      try {
        await currentBalance(vec.chain, vec.address, { fetchImpl: mockFetch });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      const valErr = caught as ValidationError;
      expect(valErr.code).toBe(vec.code);
      expect(valErr.message).not.toContain(vec.address);
      expect(JSON.stringify(valErr.details ?? {})).not.toContain(vec.address);
    }

    expect(rpcCalls).toBe(0);
    expect(rpcRequests).toEqual([]);
  });

  it("parses exchange CSV via readGrid -> exchangeRows with exact bigint Qty (scale 8-18), prices, fees, and rejects secrets", async () => {
    const csv = [
      "timestamp,pair,side,quantity,price,fee,currency,external_id",
      "2026-02-01T10:00:00Z,BTC/USD,buy,0.00001100,90000.00,1.25,USD,ex-1",
      "2026-02-02T11:30:00Z,ETH-PLN,buy,0.000000000000000001,10000.00,0.00,PLN,ex-2",
      "2026-02-03T12:00:00Z,SOL/EUR,sell,2.5,180.40,0.50,EUR,ex-3",
      "2026-02-04T15:00:00Z,BTC/USD,deposit,0.00000500,0,0.00,USD,ex-4",
    ].join("\n");

    const grid = await readGrid(Buffer.from(csv, "utf8"), "utf-8");
    const trades = exchangeRows(grid);

    expect(trades).toHaveLength(4);

    // Row 1: 1100n satoshis at scale 8, gross = 0.00001100 * 90000 = 0.99 USD = 99n cents
    expect(trades[0]!.kind).toBe("buy");
    expect(trades[0]!.quantity).toEqual({ atoms: 1100n, scale: 8 });
    expect(trades[0]!.gross).toEqual({ minor: 99n, currency: "USD" });
    expect(trades[0]!.fee).toEqual({ minor: 125n, currency: "USD" });
    expect(trades[0]!.occurredAt).toBe("2026-02-01T10:00:00.000Z");
    expect(trades[0]!.taxDay).toBe("2026-02-01");

    // Row 2: 1n wei preserved at scale 18
    expect(trades[1]!.kind).toBe("buy");
    expect(trades[1]!.quantity).toEqual({ atoms: 1n, scale: 18 });
    expect(trades[1]!.gross).toEqual({ minor: 0n, currency: "PLN" });

    // Row 3: 2.5 SOL at scale 9 (2500000000n), gross = 2.5 * 180.40 = 451.00 EUR = 45100n cents
    expect(trades[2]!.kind).toBe("sell");
    expect(trades[2]!.quantity).toEqual({ atoms: 2500000000n, scale: 9 });
    expect(trades[2]!.gross).toEqual({ minor: 45100n, currency: "EUR" });
    expect(trades[2]!.fee).toEqual({ minor: 50n, currency: "EUR" });

    // Row 4: deposit
    expect(trades[3]!.kind).toBe("deposit");
    expect(trades[3]!.quantity).toEqual({ atoms: 500n, scale: 8 });

    // Secret inside CSV cell rejected before returning trades
    const poisonedCsv = [
      "timestamp,pair,side,quantity,price,fee,currency,external_id",
      "2026-02-01T10:00:00Z,BTC/USD,buy,1,90000,0,USD,5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ",
    ].join("\n");
    const poisonedGrid = await readGrid(Buffer.from(poisonedCsv, "utf8"), "utf-8");
    expect(() => exchangeRows(poisonedGrid)).toThrow(ValidationError);
  });

  it("separates manual positions from observed balances and flags explicit reconciliation conflicts until resolved", () => {
    const scopeId = crypto.randomUUID();
    const addrId = crypto.randomUUID();

    const conflicted = reconcileCryptoBalances({
      manualPositions: [
        {
          scopeId,
          chain: "bitcoin",
          coingeckoId: "bitcoin",
          symbol: "BTC",
          tradeKind: "buy",
          quantity: { atoms: 2000n, scale: 8 },
        },
      ],
      observedAddresses: [
        {
          id: addrId,
          scopeId,
          chain: "bitcoin",
          coingeckoId: "bitcoin",
          symbol: "BTC",
          latestQuantity: { atoms: 1100n, scale: 8 },
          latestObservedAt: "2026-03-15T12:00:00.000Z",
        },
      ],
      decisions: [],
    });

    expect(conflicted).toHaveLength(1);
    expect(conflicted[0]!.status).toBe("conflict");
    expect(conflicted[0]!.requiresReconciliation).toBe(true);
    expect(conflicted[0]!.manualAtoms).toBe(2000n);
    expect(conflicted[0]!.observedAtoms).toBe(1100n);
    expect(conflicted[0]!.deltaAtoms).toBe(-900n);

    // Matching reconciliation decision resolves the exact divergence
    const resolved = reconcileCryptoBalances({
      manualPositions: [
        {
          scopeId,
          chain: "bitcoin",
          coingeckoId: "bitcoin",
          symbol: "BTC",
          tradeKind: "buy",
          quantity: { atoms: 2000n, scale: 8 },
        },
      ],
      observedAddresses: [
        {
          id: addrId,
          scopeId,
          chain: "bitcoin",
          coingeckoId: "bitcoin",
          symbol: "BTC",
          latestQuantity: { atoms: 1100n, scale: 8 },
          latestObservedAt: "2026-03-15T12:00:00.000Z",
        },
      ],
      decisions: [
        {
          scopeId,
          chain: "bitcoin",
          coingeckoId: "bitcoin",
          choice: "prefer_observed",
          manualAtoms: 2000n,
          observedAtoms: 1100n,
          scale: 8,
          reconciledAt: "2026-03-15T12:05:00.000Z",
          note: "Dust TXO confirmed",
        },
      ],
    });
    expect(resolved[0]!.status).toBe("resolved");
    expect(resolved[0]!.requiresReconciliation).toBe(false);
    expect(resolved[0]!.choice).toBe("prefer_observed");

    // If observed balance changes later (e.g. 1100 -> 1600), a new conflict surfaces!
    const reopened = reconcileCryptoBalances({
      manualPositions: [
        {
          scopeId,
          chain: "bitcoin",
          coingeckoId: "bitcoin",
          symbol: "BTC",
          tradeKind: "buy",
          quantity: { atoms: 2000n, scale: 8 },
        },
      ],
      observedAddresses: [
        {
          id: addrId,
          scopeId,
          chain: "bitcoin",
          coingeckoId: "bitcoin",
          symbol: "BTC",
          latestQuantity: { atoms: 1600n, scale: 8 },
          latestObservedAt: "2026-03-16T09:00:00.000Z",
        },
      ],
      decisions: [
        {
          scopeId,
          chain: "bitcoin",
          coingeckoId: "bitcoin",
          choice: "prefer_observed",
          manualAtoms: 2000n,
          observedAtoms: 1100n,
          scale: 8,
          reconciledAt: "2026-03-15T12:05:00.000Z",
          note: "Dust TXO confirmed",
        },
      ],
    });
    expect(reopened[0]!.status).toBe("conflict");
    expect(reopened[0]!.deltaAtoms).toBe(-400n);
  });

  it("detects embedded secrets inside mode='prose', rejects negative CSV amounts, and formats MarketQuoteDto without unitPriceMinor", async () => {
    const embeddedProseCases = [
      {
        name: "embedded WIF in prose",
        text: "My key 5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ",
        expectedKind: "wif_private_key",
      },
      {
        name: "embedded 0x 64-hex in prose",
        text: "backup 0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318 here",
        expectedKind: "hex_private_key",
      },
      {
        name: "embedded raw 64-hex in prose",
        text: "cold 4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318 key",
        expectedKind: "hex_private_key",
      },
      {
        name: "embedded xprv in prose",
        text: "wallet xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi backup",
        expectedKind: "hd_private_key",
      },
      {
        name: "embedded yprv in prose",
        text: "backup yprvABrGsX5C9jantSv4p9M2xQ4dG8P3qR9vW1yK5tN8wZ6xB2vJ7pM4qL9nT3xW6zC8dK5vQ2yP9sR4mN8qY2pL6x9W3zB5vK7nQ8tS1u",
        expectedKind: "hd_private_key",
      },
      {
        name: "embedded 12-word mnemonic preceded by prefix",
        text: "seed: abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        expectedKind: "mnemonic_seed_phrase",
      },
      {
        name: "embedded 12-word mnemonic wrapped in prose words",
        text: "wallet abandon ability able about above absent absorb abstract absurd abuse access accident note",
        expectedKind: "mnemonic_seed_phrase",
      },
      {
        name: "embedded numbered mnemonic in prose",
        text: "backup 1. legal 2. winner 3. thank 4. year 5. wave 6. sausage 7. worth 8. useful 9. legal 10. winner 11. thank 12. year done",
        expectedKind: "mnemonic_seed_phrase",
      },
      {
        name: "embedded Solana base58 keypair in prose",
        text: "sol keypair 6u792QwLnbAXC18ruuGJhG6k6goQ17uy7dbd6kwMzvqVtEzCMRQ8ogFQ8Qa7etArhg52a5Rggm6JVemzFPZev6P saved",
        expectedKind: "solana_secret_key",
      },
      {
        name: "embedded JSON byte array in prose",
        text: `sol json [${Array.from({ length: 64 }, (_, i) => (i * 11 + 3) % 256).join(",")}] end`,
        expectedKind: "solana_json_keypair",
      },
      {
        name: "embedded EVM keystore JSON in prose",
        text: 'backup: {"version":3,"crypto":{"ciphertext":"9d5a0123456789abcdef","cipher":"aes-128-ctr"}} ok',
        expectedKind: "keystore_json",
      },
    ] as const;

    for (const c of embeddedProseCases) {
      const hit = detectCryptoSecretInput(c.text, { mode: "prose" });
      expect(hit, c.name).not.toBeNull();
      expect(hit?.kind, c.name).toBe(c.expectedKind);
    }

    // Benign prose labels, notes, and CSV headers remain allowed
    expect(detectCryptoSecretInput("Hardware Ledger Nano X (cold BTC)", { mode: "prose" })).toBeNull();
    expect(detectCryptoSecretInput("Transferred 0.5 BTC on Kraken", { mode: "prose" })).toBeNull();
    expect(
      detectCryptoSecretInput(
        "timestamp,pair,side,quantity,price,fee,currency,external_id",
        { mode: "prose" },
      ),
    ).toBeNull();

    // Negative gross or fee in Exchange CSV rejects deterministically as ValidationError (not PG 500)
    const negGrossGrid = await readGrid(
      Buffer.from(
        "timestamp,pair,side,quantity,gross,fee,currency\n2026-02-01T10:00:00Z,BTC/USD,buy,0.01,-500.00,1.00,USD\n",
        "utf8",
      ),
      "utf-8",
    );
    expect(() => exchangeRows(negGrossGrid)).toThrowError(ValidationError);

    const negFeeGrid = await readGrid(
      Buffer.from(
        "timestamp,pair,side,quantity,price,fee,currency\n2026-02-01T10:00:00Z,BTC/USD,buy,0.01,90000.00,-2.00,USD\n",
        "utf8",
      ),
      "utf-8",
    );
    expect(() => exchangeRows(negFeeGrid)).toThrowError(ValidationError);

    // Contract-aligned MarketQuoteDto formatting preserves sub-cent precision and sets viewActive=true on default "all" view
    const btcQuote = MarketQuoteDtoSchema.parse({
      instrument: "crypto:bitcoin",
      currency: "PLN",
      value: { n: "360000", d: "1" },
      decimalPrice: "360000",
      at: "2026-03-15T12:00:00.000Z",
      quotedAt: "2026-03-15T12:00:00.000Z",
      fetchedAt: "2026-03-15T12:00:00.000Z",
      effectiveDay: "2026-03-15",
      source: "coingecko",
      basis: "raw",
      mic: "CRYPTO",
      interval: "spot",
      revision: 1,
      delayedSeconds: 60,
      stale: false,
    });
    const pepeQuote = MarketQuoteDtoSchema.parse({
      ...btcQuote,
      instrument: "crypto:pepe",
      currency: "USD",
      value: { n: "4251", d: "100000000" },
      decimalPrice: "0.00004251",
    });

    expect(formatQuoteDecimalPrice(btcQuote, "en-US")).toBe("360,000.00 PLN");
    expect(formatQuoteDecimalPrice(pepeQuote, "en-US")).toBe("0.00004251 USD");
    const defaultQs = buildCryptoOverviewQueryParams({
      view: "all",
      baseCurrency: "PLN",
      includeArchived: false,
    });
    expect(defaultQs.get("viewActive")).toBe("true");
  });
});

describe("M3-08 · HTTP API, zero Pino input logging, provider disclosure, RLS isolation & OpenAPI parity", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;

  const origin = "http://localhost:3308";
  const capturedLogs: string[] = [];
  const logStream = new Writable({
    write(chunk, _encoding, callback) {
      capturedLogs.push(chunk.toString("utf8"));
      callback();
    },
  });

  let rpcCalls = 0;
  let currentMode: "valid" | "mismatch" = "valid";

  const mockWalletFetch: typeof fetch = async (input, init) => {
    rpcCalls += 1;
    const url = String(input);
    if (url.includes("blockstream.info/api/address/")) {
      return new Response(
        JSON.stringify({
          address: VALID_BTC_BECH32,
          chain_stats: { funded_txo_sum: 1500, spent_txo_sum: 400 },
        }),
        { status: 200 },
      );
    }
    if (url.includes("solana.com")) {
      return new Response(
        '{"jsonrpc":"2.0","id":1,"result":{"context":{"slot":100},"value":1}}',
        { status: 200 },
      );
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id: number;
      method: string;
    };
    if (body.method === "eth_chainId") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: currentMode === "mismatch" ? "0x89" : "0x1",
        }),
        { status: 200 },
      );
    }
    if (body.method === "eth_getBalance") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x1" }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  const mockCryptoMarketProvider: PriceProvider & {
    source: string;
    licenseTier: string;
    delayedSeconds: number;
    mic: string;
  } = {
    source: "coingecko",
    licenseTier: "byok",
    delayedSeconds: 60,
    mic: "CRYPTO",
    async spot(instrument: string, currency: Currency): Promise<Quote> {
      const id = instrument.replace(/^crypto:/, "");
      const priceStr =
        id === "bitcoin"
          ? "360000"
          : id === "ethereum"
            ? "10000"
            : id === "solana"
              ? "700"
              : "5";
      return {
        instrument: `crypto:${id}`,
        currency,
        value: { n: BigInt(priceStr), d: 1n },
        at: "2026-03-15T12:00:00.000Z",
        source: "coingecko",
        basis: "raw",
      };
    },
    async history(
      instrument: string,
      currency: Currency,
      from: Day,
      to: Day,
    ): Promise<Quote[]> {
      const id = instrument.replace(/^crypto:/, "");
      const priceN = id === "bitcoin" ? 355000n : 9800n;
      return [
        {
          instrument: `crypto:${id}`,
          currency,
          value: { n: priceN, d: 1n },
          at: `${from}T23:59:59.000Z`,
          source: "coingecko",
          basis: "raw",
        },
        {
          instrument: `crypto:${id}`,
          currency,
          value: { n: priceN + 1000n, d: 1n },
          at: `${to}T23:59:59.000Z`,
          source: "coingecko",
          basis: "raw",
        },
      ];
    },
  };

  const fixedWalletOptions: WalletBalanceOptions = {
    fetchImpl: mockWalletFetch,
    now: () => "2026-03-15T12:00:00.000Z" as Instant,
  };

  interface UserSession {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let ownerA: UserSession;
  let memberB: UserSession;
  let viewerC: UserSession;
  let otherOwner: UserSession;
  let wsA: Id;
  let wsB: Id;

  async function signUpSession(name: string): Promise<UserSession> {
    const email = `m308-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `M308Pass!-${crypto.randomBytes(6).toString("hex")}`;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { name, email, password },
    });
    expect(res.statusCode).toBe(200);
    const jar = extractSetCookies(res.headers["set-cookie"]);
    const userId = (res.json() as { user: { id: string } }).user.id;
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [userId],
    );
    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const { csrfToken } = csrfRes.json() as { csrfToken: string };
    return { userId, email, cookie: toCookieHeader(jar), csrfToken };
  }

  function writeHeaders(
    user: UserSession,
    workspaceId: Id,
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": `m308-${crypto.randomUUID()}`,
      "content-type": "application/json",
    };
  }

  function deleteHeaders(
    user: UserSession,
    workspaceId: Id,
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": `m308-${crypto.randomUUID()}`,
    };
  }

  function readHeaders(
    user: UserSession,
    workspaceId: Id,
  ): Record<string, string> {
    return {
      cookie: user.cookie,
      "x-workspace-id": workspaceId,
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_app"]));
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    authPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_auth"]));
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    app = await buildServer({
      logger: {
        level: "trace",
        stream: logStream,
      },
      staticDir: false,
      pool: appPool,
      workerPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      walletOptions: fixedWalletOptions,
      quoteProviders: {
        crypto: mockCryptoMarketProvider,
      },
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });
    await app.ready();

    ownerA = await signUpSession("Crypto Owner A");
    memberB = await signUpSession("Crypto Member B");
    viewerC = await signUpSession("Crypto Viewer C");
    otherOwner = await signUpSession("Crypto Other Owner");

    const hhA = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Crypto Household A",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsA = hhA.workspace.id;
    const ctxA: Ctx = hhA.ctx;

    const invB = await invite(ctxA, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    const invC = await invite(ctxA, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    const hhB = await createHouseholdWorkspace(
      otherOwner.userId,
      {
        name: "Crypto Household B",
        baseCurrency: "USD",
        timezone: "America/New_York",
        country: "US",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsB = hhB.workspace.id;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("enforces module gate, provider disclosure, zero-RPC/zero-log secret rejection, balance refresh, exchange CSV, conflict reconciliation, RLS isolation, and OpenAPI parity", async () => {
    // 1. Module disabled -> 403 MODULE_DISABLED
    const disabledOverview = await app.inject({
      method: "GET",
      url: "/api/v1/crypto/overview",
      headers: readHeaders(ownerA, wsA),
    });
    expect(disabledOverview.statusCode).toBe(403);
    expect(disabledOverview.json().code).toBe("MODULE_DISABLED");
    expect(rpcCalls).toBe(0);

    // Enable investments_net_worth in both workspaces
    for (const [u, ws] of [
      [ownerA, wsA],
      [otherOwner, wsB],
    ] as const) {
      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: writeHeaders(u, ws),
        payload: { enabledModules: ["investments_net_worth"] },
      });
      expect(modRes.statusCode).toBe(200);
    }

    // 2. Disclosure acknowledgment is mandatory
    const noDisclosureRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        chain: "bitcoin",
        address: VALID_BTC_BECH32,
        label: "Cold BTC",
        acknowledgeProviderDisclosure: false,
      },
    });
    expect(noDisclosureRes.statusCode).toBe(422);
    expect(noDisclosureRes.json().code).toBe("PROVIDER_DISCLOSURE_REQUIRED");
    expect(rpcCalls).toBe(0);

    // 3. Reject every private key / seed / keystore over HTTP with 422, 0 RPC calls, 0 DB rows, and 0 Pino input leakage!
    capturedLogs.length = 0;
    for (const vec of REJECTED_SECRETS) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/crypto/addresses",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          chain: vec.chain,
          address: vec.input,
          label: "Should Never Persist",
          acknowledgeProviderDisclosure: true,
        },
      });
      expect(res.statusCode, vec.name).toBe(422);
      expect(res.json().code, vec.name).toBe("CRYPTO_SECRET_FORBIDDEN");
      expect(res.payload).not.toContain(vec.input.slice(0, 12));
    }

    // Also test secret in query string -> URL sanitizer redacts in Pino logs
    await app.inject({
      method: "GET",
      url: `/api/v1/crypto/overview?address=${encodeURIComponent(REJECTED_SECRETS[0].input)}`,
      headers: readHeaders(ownerA, wsA),
    });

    expect(capturedLogs.length).toBeGreaterThan(0);
    const combinedLogText = capturedLogs.join("\n");
    for (const vec of REJECTED_SECRETS) {
      const probe = vec.input.slice(0, 16);
      expect(combinedLogText).not.toContain(probe);
    }
    expect(rpcCalls).toBe(0);

    // 3b. Reject RPC chainId mismatch when fetchInitialBalance: true
    currentMode = "mismatch";
    const mismatchRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        chain: "ethereum",
        address: VALID_EVM_ADDRESS,
        label: "Wrong Chain Node",
        acknowledgeProviderDisclosure: true,
        fetchInitialBalance: true,
      },
    });
    expect(mismatchRes.statusCode).toBe(502);
    expect(mismatchRes.json().code).toBe("RPC_CHAIN_MISMATCH");
    currentMode = "valid";
    rpcCalls = 0;

    // 3c. Reject native address coingeckoId mismatch -> 422 COINGECKO_ID_MISMATCH, 0 RPC calls
    const badCoinIdRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        chain: "bitcoin",
        address: VALID_BTC_BECH32,
        label: "Mismatched Asset",
        coingeckoId: "ethereum",
        acknowledgeProviderDisclosure: true,
      },
    });
    expect(badCoinIdRes.statusCode).toBe(422);
    expect(badCoinIdRes.json().code).toBe("COINGECKO_ID_MISMATCH");
    expect(rpcCalls).toBe(0);

    // 3d. Reject embedded prose secrets in label / notes / note -> 422 CRYPTO_SECRET_FORBIDDEN & 0 Pino leaks
    capturedLogs.length = 0;
    const embeddedVectors = [
      {
        label: "embedded WIF",
        secret: "5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ",
        prose: "My key 5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ",
      },
      {
        label: "embedded 0x hex",
        secret: "0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318",
        prose: "backup 0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318 note",
      },
      {
        label: "embedded xprv",
        secret: "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi",
        prose: "vault xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi key",
      },
      {
        label: "embedded 12-word seed",
        secret: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        prose: "seed: abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      },
    ] as const;

    for (const ev of embeddedVectors) {
      const addrLabelReject = await app.inject({
        method: "POST",
        url: "/api/v1/crypto/addresses",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          chain: "bitcoin",
          address: VALID_BTC_BECH32,
          label: ev.prose,
          acknowledgeProviderDisclosure: true,
        },
      });
      expect(addrLabelReject.statusCode, `label ${ev.label}`).toBe(422);
      expect(addrLabelReject.json().code).toBe("CRYPTO_SECRET_FORBIDDEN");

      const manualNotesReject = await app.inject({
        method: "POST",
        url: "/api/v1/crypto/manual-positions",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          visibility: "shared",
          chain: "bitcoin",
          symbol: "BTC",
          tradeKind: "buy",
          quantity: { atoms: "100", scale: 8 },
          acquiredAt: "2026-02-01T10:00:00.000Z",
          notes: ev.prose,
        },
      });
      expect(manualNotesReject.statusCode, `notes ${ev.label}`).toBe(422);
      expect(manualNotesReject.json().code).toBe("CRYPTO_SECRET_FORBIDDEN");

      const reconcileNoteReject = await app.inject({
        method: "POST",
        url: "/api/v1/crypto/reconcile",
        headers: writeHeaders(ownerA, wsA),
        payload: {
          visibility: "shared",
          chain: "bitcoin",
          coingeckoId: "bitcoin",
          choice: "prefer_observed",
          note: ev.prose,
        },
      });
      expect(reconcileNoteReject.statusCode, `note ${ev.label}`).toBe(422);
      expect(reconcileNoteReject.json().code).toBe("CRYPTO_SECRET_FORBIDDEN");
    }

    const embeddedLogText = capturedLogs.join("\n");
    for (const ev of embeddedVectors) {
      expect(embeddedLogText).not.toContain(ev.secret.slice(0, 16));
    }
    expect(rpcCalls).toBe(0);

    const dbCountAfterReject = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.crypto_addresses WHERE workspace_id = $1::uuid",
      [wsA],
    );
    expect(Number(dbCountAfterReject.rows[0]?.cnt)).toBe(0);

    const dbManualCountAfterReject = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.crypto_manual_positions WHERE workspace_id = $1::uuid",
      [wsA],
    );
    expect(Number(dbManualCountAfterReject.rows[0]?.cnt)).toBe(0);

    const dbRecCountAfterReject = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.crypto_reconciliations WHERE workspace_id = $1::uuid",
      [wsA],
    );
    expect(Number(dbRecCountAfterReject.rows[0]?.cnt)).toBe(0);

    // 4. Register valid public BTC, ETH (private), and SOL addresses
    const addBtcRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        chain: "bitcoin",
        address: VALID_BTC_BECH32,
        label: "Ledger BTC",
        visibility: "shared",
        acknowledgeProviderDisclosure: true,
      },
    });
    expect(addBtcRes.statusCode).toBe(201);
    const btcAddrId = addBtcRes.json().address.id as string;

    const addEthPrivRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        chain: "ethereum",
        address: VALID_EVM_ADDRESS,
        label: "Owner Private ETH",
        visibility: "private",
        acknowledgeProviderDisclosure: true,
      },
    });
    expect(addEthPrivRes.statusCode).toBe(201);
    const ethPrivId = addEthPrivRes.json().address.id as string;

    // 5. Refresh balances -> preserves exact 1100n sat and 1n wei + observation history
    const refreshBtc = await app.inject({
      method: "POST",
      url: `/api/v1/crypto/addresses/${btcAddrId}/refresh`,
      headers: writeHeaders(ownerA, wsA),
      payload: {},
    });
    expect(refreshBtc.statusCode).toBe(200);
    expect(refreshBtc.json().address.latestQuantity).toEqual({
      atoms: "1100",
      scale: 8,
    });
    expect(refreshBtc.json().observation.observedAt).toBe(
      "2026-03-15T12:00:00.000Z",
    );

    const refreshEth = await app.inject({
      method: "POST",
      url: `/api/v1/crypto/addresses/${ethPrivId}/refresh`,
      headers: writeHeaders(ownerA, wsA),
      payload: {},
    });
    expect(refreshEth.statusCode).toBe(200);
    expect(refreshEth.json().address.latestQuantity).toEqual({
      atoms: "1",
      scale: 18,
    });

    // 6. Add manual BTC position (2000 sat) & exchange CSV import (500 sat deposit -> total manual 2500 sat vs observed 1100 sat!)
    const manualRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/manual-positions",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        coingeckoId: "bitcoin",
        symbol: "BTC",
        tradeKind: "buy",
        quantity: { atoms: "2000", scale: 8 },
        costBasis: { minor: "720", currency: "PLN" },
        acquiredAt: "2026-02-01T10:00:00.000Z",
      },
    });
    expect(manualRes.statusCode).toBe(201);

    const csvImportRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/exchange-csv/import",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        csvText:
          "timestamp,pair,side,quantity,price,fee,currency,external_id\n2026-02-04T15:00:00Z,BTC/PLN,deposit,0.00000500,0,0,PLN,krk-dep-1\n",
      },
    });
    expect(csvImportRes.statusCode).toBe(201);
    expect(csvImportRes.json().importedCount).toBe(1);

    // 6b. Duplicate externalId -> 409 DUPLICATE_EXTERNAL_ID; negative cost/fee -> 422 (never 500)
    const dupExternalRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/manual-positions",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        coingeckoId: "bitcoin",
        symbol: "BTC",
        tradeKind: "buy",
        quantity: { atoms: "100", scale: 8 },
        costBasis: { minor: "100", currency: "PLN" },
        acquiredAt: "2026-02-04T15:00:00.000Z",
        externalId: "krk-dep-1",
      },
    });
    expect(dupExternalRes.statusCode).toBe(409);
    expect(dupExternalRes.json().code).toBe("DUPLICATE_EXTERNAL_ID");

    const negCostManualRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/manual-positions",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        symbol: "BTC",
        tradeKind: "buy",
        quantity: { atoms: "100", scale: 8 },
        costBasis: { minor: "-500", currency: "PLN" },
        acquiredAt: "2026-02-01T10:00:00.000Z",
      },
    });
    expect(negCostManualRes.statusCode).toBe(422);

    const negFeeManualRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/manual-positions",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        symbol: "BTC",
        tradeKind: "buy",
        quantity: { atoms: "100", scale: 8 },
        fee: { minor: "-25", currency: "PLN" },
        acquiredAt: "2026-02-01T10:00:00.000Z",
      },
    });
    expect(negFeeManualRes.statusCode).toBe(422);

    const negCsvRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/exchange-csv/import",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        csvText:
          "timestamp,pair,side,quantity,gross,fee,currency\n2026-02-04T15:00:00Z,BTC/PLN,buy,0.00000500,-100,0,PLN\n",
      },
    });
    expect(negCsvRes.statusCode).toBe(422);
    expect(negCsvRes.json().code).toBe("INVALID_AMOUNT");

    // 7. Overview on default view with viewActive=true returns schema-valid MarketQuoteDto spot + history compatible with Crypto.tsx formatter
    const overviewQs = buildCryptoOverviewQueryParams({
      view: "all",
      baseCurrency: "PLN",
      includeArchived: false,
    });
    overviewQs.set("from", "2026-03-10");
    overviewQs.set("to", "2026-03-15");
    expect(overviewQs.get("viewActive")).toBe("true");
    const overviewRes = await app.inject({
      method: "GET",
      url: `/api/v1/crypto/overview?${overviewQs.toString()}`,
      headers: readHeaders(ownerA, wsA),
    });
    expect(overviewRes.statusCode).toBe(200);
    const overview = CryptoOverviewResponseSchema.parse(overviewRes.json());
    expect(overview.addresses).toHaveLength(2);
    expect(overview.manualPositions).toHaveLength(2);

    const btcReconcile = overview.reconciliations.find(
      (r) => r.chain === "bitcoin" && r.visibility === "shared",
    );
    expect(btcReconcile).toBeDefined();
    expect(btcReconcile!.status).toBe("conflict");
    expect(btcReconcile!.manualAtoms).toBe("2500");
    expect(btcReconcile!.observedAtoms).toBe("1100");
    expect(btcReconcile!.deltaAtoms).toBe("-1400");

    const btcPriceSeries = overview.assetPrices.find(
      (p) => p.coingeckoId === "bitcoin",
    );
    expect(btcPriceSeries).toBeDefined();
    expect(btcPriceSeries!.refreshSkipped).toBe(false);
    expect(btcPriceSeries!.spotQuote).not.toBeNull();
    expect(btcPriceSeries!.history.length).toBeGreaterThanOrEqual(2);
    const parsedSpot = MarketQuoteDtoSchema.parse(btcPriceSeries!.spotQuote);
    expect(formatQuoteDecimalPrice(parsedSpot, "en-US")).toBe("360,000.00 PLN");
    const parsedHist = MarketQuoteDtoSchema.parse(btcPriceSeries!.history[0]);
    expect(formatQuoteDecimalPrice(parsedHist, "en-US")).toContain("PLN");

    // 8. Reconcile explicitly -> rejects secret pasted in note even when real conflict exists (zero DB write), then valid reconcile marks resolved
    const secretReconcileNoteRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/reconcile",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        coingeckoId: "bitcoin",
        choice: "prefer_observed",
        note: "backup WIF 5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ",
      },
    });
    expect(secretReconcileNoteRes.statusCode).toBe(422);
    expect(secretReconcileNoteRes.json().code).toBe("CRYPTO_SECRET_FORBIDDEN");
    const recCountBeforeValid = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.crypto_reconciliations WHERE workspace_id = $1::uuid",
      [wsA],
    );
    expect(Number(recCountBeforeValid.rows[0]?.cnt)).toBe(0);

    const reconcileRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/reconcile",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        coingeckoId: "bitcoin",
        choice: "prefer_observed",
        note: "Confirmed UTXO balance on-chain",
      },
    });
    expect(reconcileRes.statusCode).toBe(200);
    expect(reconcileRes.json().reconciliation.status).toBe("resolved");
    expect(reconcileRes.json().reconciliation.choice).toBe("prefer_observed");

    // 9. Viewer read-only & household/workspace RLS isolation
    const viewerOverview = await app.inject({
      method: "GET",
      url: "/api/v1/crypto/overview?view=all",
      headers: readHeaders(viewerC, wsA),
    });
    expect(viewerOverview.statusCode).toBe(200);
    expect(viewerOverview.json().canWrite).toBe(false);
    // Viewer sees shared BTC address, NEVER owner's private ETH address!
    expect(
      viewerOverview.json().addresses.map((a: { id: string }) => a.id),
    ).toEqual([btcAddrId]);

    const viewerWrite = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/manual-positions",
      headers: writeHeaders(viewerC, wsA),
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        symbol: "BTC",
        tradeKind: "buy",
        quantity: { atoms: "100", scale: 8 },
        acquiredAt: "2026-03-01T00:00:00.000Z",
      },
    });
    expect(viewerWrite.statusCode).toBe(403);

    // Member B cannot access Owner A's private ETH address -> 404
    const memberTouchPriv = await app.inject({
      method: "POST",
      url: `/api/v1/crypto/addresses/${ethPrivId}/refresh`,
      headers: writeHeaders(memberB, wsA),
      payload: {},
    });
    expect(memberTouchPriv.statusCode).toBe(404);

    // Cross-workspace Owner B cannot access wsA BTC address -> 404
    const crossWsDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/crypto/addresses/${btcAddrId}`,
      headers: deleteHeaders(otherOwner, wsB),
    });
    expect(crossWsDelete.statusCode).toBe(404);

    // 10. Archiving address preserves observation history in DB!
    const archiveRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/crypto/addresses/${btcAddrId}`,
      headers: deleteHeaders(ownerA, wsA),
    });
    expect(archiveRes.statusCode).toBe(200);
    expect(archiveRes.json().address.archivedAt).not.toBeNull();

    const obsCount = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.crypto_balance_observations WHERE address_id = $1::uuid",
      [btcAddrId],
    );
    expect(Number(obsCount.rows[0]?.cnt)).toBe(1);

    // 11. OpenAPI route parity check
    const openApiRes = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
      headers: readHeaders(ownerA, wsA),
    });
    expect(openApiRes.statusCode).toBe(200);
    const livePaths = Object.keys((openApiRes.json() as { paths: Record<string, unknown> }).paths);
    const staticDoc = buildOpenApiDocument();
    expect(livePaths).toContain("/api/v1/crypto/overview");
    expect(livePaths).toContain("/api/v1/crypto/addresses");
    expect(livePaths).toContain("/api/v1/crypto/addresses/{id}/refresh");
    expect(livePaths).toContain("/api/v1/crypto/addresses/{id}");
    expect(livePaths).toContain("/api/v1/crypto/manual-positions");
    expect(livePaths).toContain("/api/v1/crypto/exchange-csv/import");
    expect(livePaths).toContain("/api/v1/crypto/reconcile");
    expect(Object.keys(staticDoc.paths)).toEqual(livePaths);
  }, 30_000);
});
