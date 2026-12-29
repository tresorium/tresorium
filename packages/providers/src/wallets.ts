import {
  assertPublicCryptoAddress,
  CRYPTO_CHAIN_META,
  type CryptoChain,
  DomainError,
  type Instant,
  maskCryptoSecretsInText,
  type Qty,
  ValidationError,
} from "@tresorium/core";
import { assertAllowedHttpsUrl } from "@tresorium/country-packs/pl/fx";
import { isLosslessNumber } from "lossless-json";
import { type Dispatcher, request as undiciRequest } from "undici";
import { z } from "zod";
import {
  parseLosslessJsonText,
  redactMarketUrl,
  sanitizeMarketErrorText,
  validateLosslessDto,
} from "./marketShared.js";

export const DEFAULT_ESPLORA_API_URL = "https://blockstream.info/api" as const;

export const DEFAULT_RPC_URL_BY_CHAIN: Readonly<Record<CryptoChain, string>> =
  Object.freeze({
    bitcoin: DEFAULT_ESPLORA_API_URL,
    ethereum: "https://ethereum-rpc.publicnode.com",
    base: "https://base-rpc.publicnode.com",
    arbitrum: "https://arbitrum-one-rpc.publicnode.com",
    polygon: "https://polygon-bor-rpc.publicnode.com",
    solana: "https://api.mainnet-beta.solana.com",
  });

export const DEFAULT_WALLET_ALLOWED_HOSTS: readonly string[] = Object.freeze([
  "blockstream.info",
  "mempool.space",
  "ethereum-rpc.publicnode.com",
  "base-rpc.publicnode.com",
  "arbitrum-one-rpc.publicnode.com",
  "polygon-bor-rpc.publicnode.com",
  "api.mainnet-beta.solana.com",
]);

const DEFAULT_WALLET_TIMEOUT_MS = 10_000;
const DEFAULT_WALLET_MAX_BYTES = 1 * 1024 * 1024;

export interface WalletBalanceOptions {
  readonly rpcUrl?: string;
  readonly rpcUrls?: Partial<Record<CryptoChain, string>>;
  readonly allowedHosts?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly dispatcher?: Dispatcher;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Instant;
}

export interface WalletBalanceResult {
  readonly quantity: Qty;
  readonly observedAt: Instant;
}

const LosslessNonNegativeBigIntSchema = z.preprocess(
  (val) => {
    if (isLosslessNumber(val)) return val.value;
    if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) {
      return String(val);
    }
    if (typeof val === "string") return val.trim();
    return val;
  },
  z
    .string()
    .regex(/^\d{1,78}$/, "Expected non-negative base-10 integer")
    .transform((text) => BigInt(text)),
);

const EsploraAddressStatsSchema = z.object({
  chain_stats: z.object({
    funded_txo_sum: LosslessNonNegativeBigIntSchema,
    spent_txo_sum: LosslessNonNegativeBigIntSchema,
  }),
});

const JsonRpcHexResultSchema = z.object({
  jsonrpc: z.literal("2.0").optional(),
  id: z.unknown().optional(),
  error: z.undefined().optional(),
  result: z
    .string()
    .trim()
    .regex(/^0x[0-9a-fA-F]+$/, "Expected 0x-prefixed hex value"),
});

const JsonRpcErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.unknown().optional(),
    message: z.string().max(512).optional(),
  }),
});

const SolanaGetBalanceResponseSchema = z.object({
  jsonrpc: z.literal("2.0").optional(),
  id: z.unknown().optional(),
  error: z.undefined().optional(),
  result: z.object({
    value: LosslessNonNegativeBigIntSchema,
  }),
});

function sanitizeWalletError(err: unknown, url?: string): string {
  const masked = maskCryptoSecretsInText(sanitizeMarketErrorText(err, 200));
  if (!url) return masked;
  return masked.replace(url, redactMarketUrl(url));
}

async function executeBoundedHttp(params: {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly body?: string;
  readonly source: string;
  readonly allowedHostSet: ReadonlySet<string>;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly dispatcher?: Dispatcher;
  readonly fetchImpl?: typeof fetch;
}): Promise<{ readonly status: number; readonly text: string }> {
  const validated = assertAllowedHttpsUrl(params.url, params.allowedHostSet);
  const timeoutSignal = AbortSignal.timeout(params.timeoutMs);

  try {
    if (params.fetchImpl) {
      const response = await params.fetchImpl(validated.toString(), {
        method: params.method,
        headers: {
          accept: "application/json",
          ...(params.method === "POST"
            ? { "content-type": "application/json" }
            : {}),
        },
        ...(params.body !== undefined ? { body: params.body } : {}),
        signal: timeoutSignal,
      });
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > params.maxResponseBytes) {
        throw new DomainError(
          `${params.source} response exceeded ${params.maxResponseBytes} byte limit`,
          {
            statusCode: 502,
            code: "WALLET_RESPONSE_TOO_LARGE",
            details: { source: params.source, url: redactMarketUrl(params.url) },
          },
        );
      }
      return { status: response.status, text };
    }

    const response = await undiciRequest(validated, {
      method: params.method,
      headers: {
        accept: "application/json",
        "user-agent": "Tresorium-WalletObserver/1.0",
        ...(params.method === "POST"
          ? { "content-type": "application/json" }
          : {}),
      },
      ...(params.body !== undefined ? { body: params.body } : {}),
      headersTimeout: params.timeoutMs,
      bodyTimeout: params.timeoutMs,
      signal: timeoutSignal,
      ...(params.dispatcher ? { dispatcher: params.dispatcher } : {}),
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const rawChunk of response.body) {
        const buf = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : Buffer.from(rawChunk as Uint8Array);
        totalBytes += buf.byteLength;
        if (totalBytes > params.maxResponseBytes) {
          response.body.destroy();
          throw new DomainError(
            `${params.source} response exceeded ${params.maxResponseBytes} byte limit`,
            {
              statusCode: 502,
              code: "WALLET_RESPONSE_TOO_LARGE",
              details: {
                source: params.source,
                url: redactMarketUrl(params.url),
              },
            },
          );
        }
        chunks.push(buf);
      }
    } catch (err) {
      response.body.destroy();
      throw err;
    }

    return {
      status: response.statusCode,
      text: Buffer.concat(chunks, totalBytes).toString("utf8"),
    };
  } catch (err) {
    if (err instanceof DomainError) {
      throw err;
    }
    const rec = err as { name?: unknown; code?: unknown } | null;
    if (
      rec &&
      (rec.name === "TimeoutError" ||
        rec.name === "AbortError" ||
        rec.code === "ABORT_ERR" ||
        rec.code === "UND_ERR_HEADERS_TIMEOUT" ||
        rec.code === "UND_ERR_BODY_TIMEOUT")
    ) {
      throw new DomainError(
        `${params.source} request timed out after ${params.timeoutMs}ms`,
        {
          statusCode: 504,
          code: "WALLET_PROVIDER_TIMEOUT",
          details: { source: params.source, url: redactMarketUrl(params.url) },
        },
      );
    }
    throw new DomainError(
      `${params.source} network error: ${sanitizeWalletError(err, params.url)}`,
      {
        statusCode: 502,
        code: "WALLET_RPC_ERROR",
        details: { source: params.source, url: redactMarketUrl(params.url) },
      },
    );
  }
}

function resolveChainEndpoint(
  chain: CryptoChain,
  options: WalletBalanceOptions,
): string {
  const raw =
    options.rpcUrls?.[chain] ??
    options.rpcUrl ??
    DEFAULT_RPC_URL_BY_CHAIN[chain];
  return raw.replace(/\/+$/, "");
}

function assertOkStatus(
  status: number,
  text: string,
  source: string,
  url: string,
): void {
  if (status === 429) {
    throw new DomainError(`${source} rate limit exceeded (HTTP 429)`, {
      statusCode: 429,
      code: "WALLET_RATE_LIMITED",
      details: { source, url: redactMarketUrl(url) },
    });
  }
  if (status < 200 || status >= 300) {
    throw new DomainError(
      `${source} failed with HTTP ${status}: ${sanitizeWalletError(text, url)}`,
      {
        statusCode: 502,
        code: "WALLET_RPC_HTTP_ERROR",
        details: { source, status, url: redactMarketUrl(url) },
      },
    );
  }
}

function assertNoJsonRpcError(
  parsed: unknown,
  source: string,
  url: string,
): void {
  const errEnv = JsonRpcErrorEnvelopeSchema.safeParse(parsed);
  if (errEnv.success) {
    const msg = sanitizeWalletError(
      errEnv.data.error.message ?? "RPC error",
      url,
    );
    throw new DomainError(`${source} returned JSON-RPC error: ${msg}`, {
      statusCode: 502,
      code: "WALLET_RPC_ERROR",
      details: { source, url: redactMarketUrl(url) },
    });
  }
}

/**
 * Observes the current native spot balance of an explicitly supplied public
 * blockchain address (watch-only; zero transaction broadcasting, zero DeFi/ERC-20/SPL
 * indexing, and strict pre-rejection of any private key or seed phrase before RPC or logging).
 */
export async function currentBalance(
  chain: string,
  address: string,
  options: WalletBalanceOptions = {},
): Promise<WalletBalanceResult> {
  // STRICT SECURITY GUARD: Validate chain + public address and reject ALL private keys,
  // WIFs, xprvs, BIP-39 seeds, keystores, and malformed inputs BEFORE any URL, RPC, or log!
  const validated = assertPublicCryptoAddress(chain, address);

  const timeoutMs = options.timeoutMs ?? DEFAULT_WALLET_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes ?? DEFAULT_WALLET_MAX_BYTES;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new ValidationError("timeoutMs must be a positive safe integer", {
      code: "INVALID_TIMEOUT",
    });
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new ValidationError(
      "maxResponseBytes must be a positive safe integer",
      { code: "INVALID_MAX_RESPONSE_BYTES" },
    );
  }

  const allowedHostSet = new Set(
    (options.allowedHosts ?? DEFAULT_WALLET_ALLOWED_HOSTS).map((h) =>
      h.trim().toLowerCase(),
    ),
  );
  const now = options.now ?? (() => new Date().toISOString());
  const meta = CRYPTO_CHAIN_META[validated.chain];
  const endpointBase = resolveChainEndpoint(validated.chain, options);

  if (validated.chain === "bitcoin") {
    const url = `${endpointBase}/address/${encodeURIComponent(validated.address)}`;
    const res = await executeBoundedHttp({
      method: "GET",
      url,
      source: "esplora",
      allowedHostSet,
      timeoutMs,
      maxResponseBytes,
      dispatcher: options.dispatcher,
      fetchImpl: options.fetchImpl,
    });
    assertOkStatus(res.status, res.text, "esplora", url);
    const parsed = parseLosslessJsonText(
      res.text,
      "esplora",
      "INVALID_ESPLORA_PAYLOAD",
    );
    const dto = validateLosslessDto(
      parsed,
      EsploraAddressStatsSchema,
      "esplora",
      "INVALID_ESPLORA_PAYLOAD",
    );
    const funded = dto.chain_stats.funded_txo_sum;
    const spent = dto.chain_stats.spent_txo_sum;
    if (spent > funded) {
      throw new DomainError(
        "Invalid Esplora UTXO totals: spent_txo_sum exceeds funded_txo_sum",
        {
          statusCode: 502,
          code: "INVALID_ESPLORA_PAYLOAD",
          details: { source: "esplora" },
        },
      );
    }
    return {
      quantity: {
        atoms: funded - spent,
        scale: meta.nativeScale,
      },
      observedAt: now(),
    };
  }

  if (meta.kind === "evm") {
    const source = `evm:${validated.chain}`;
    // Step 1: Verify RPC network matches expected EVM chain ID BEFORE querying balance
    const chainIdRes = await executeBoundedHttp({
      method: "POST",
      url: endpointBase,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_chainId",
        params: [],
      }),
      source,
      allowedHostSet,
      timeoutMs,
      maxResponseBytes,
      dispatcher: options.dispatcher,
      fetchImpl: options.fetchImpl,
    });
    assertOkStatus(chainIdRes.status, chainIdRes.text, source, endpointBase);
    const chainIdJson = parseLosslessJsonText(
      chainIdRes.text,
      source,
      "INVALID_EVM_RPC_PAYLOAD",
    );
    assertNoJsonRpcError(chainIdJson, source, endpointBase);
    const chainIdDto = validateLosslessDto(
      chainIdJson,
      JsonRpcHexResultSchema,
      source,
      "INVALID_EVM_RPC_PAYLOAD",
    );
    const actualChainId = BigInt(chainIdDto.result);
    if (actualChainId !== meta.evmChainIdBigInt) {
      throw new DomainError(
        `EVM RPC chain ID mismatch for ${validated.chain}: expected ${meta.evmChainIdHex}, received ${chainIdDto.result}`,
        {
          statusCode: 502,
          code: "RPC_CHAIN_MISMATCH",
          details: {
            chain: validated.chain,
            expectedChainId: meta.evmChainIdHex,
            actualChainId: chainIdDto.result,
          },
        },
      );
    }

    // Step 2: Query native balance at latest finalized/head state
    const balRes = await executeBoundedHttp({
      method: "POST",
      url: endpointBase,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "eth_getBalance",
        params: [validated.address, "latest"],
      }),
      source,
      allowedHostSet,
      timeoutMs,
      maxResponseBytes,
      dispatcher: options.dispatcher,
      fetchImpl: options.fetchImpl,
    });
    assertOkStatus(balRes.status, balRes.text, source, endpointBase);
    const balJson = parseLosslessJsonText(
      balRes.text,
      source,
      "INVALID_EVM_RPC_PAYLOAD",
    );
    assertNoJsonRpcError(balJson, source, endpointBase);
    const balDto = validateLosslessDto(
      balJson,
      JsonRpcHexResultSchema,
      source,
      "INVALID_EVM_RPC_PAYLOAD",
    );
    return {
      quantity: {
        atoms: BigInt(balDto.result),
        scale: meta.nativeScale,
      },
      observedAt: now(),
    };
  }

  // Solana native balance with commitment="finalized"
  const solRes = await executeBoundedHttp({
    method: "POST",
    url: endpointBase,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getBalance",
      params: [validated.address, { commitment: "finalized" }],
    }),
    source: "solana",
    allowedHostSet,
    timeoutMs,
    maxResponseBytes,
    dispatcher: options.dispatcher,
    fetchImpl: options.fetchImpl,
  });
  assertOkStatus(solRes.status, solRes.text, "solana", endpointBase);
  const solJson = parseLosslessJsonText(
    solRes.text,
    "solana",
    "INVALID_SOLANA_RPC_PAYLOAD",
  );
  assertNoJsonRpcError(solJson, "solana", endpointBase);
  const solDto = validateLosslessDto(
    solJson,
    SolanaGetBalanceResponseSchema,
    "solana",
    "INVALID_SOLANA_RPC_PAYLOAD",
  );
  return {
    quantity: {
      atoms: solDto.result.value,
      scale: meta.nativeScale,
    },
    observedAt: now(),
  };
}
