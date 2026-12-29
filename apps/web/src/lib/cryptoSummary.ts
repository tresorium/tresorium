import {
  normalizeCurrency,
  valueCryptoQtyAtQuote,
  type CryptoManualChain,
  type Visibility,
} from "@tresorium/core";

export interface CryptoSummaryManualPositionInput {
  readonly scopeId?: string;
  readonly visibility: Visibility;
  readonly tradeKind: "buy" | "sell" | "deposit" | "withdrawal" | "fee";
  readonly chain: CryptoManualChain | string;
  readonly coingeckoId: string;
  readonly symbol: string;
  readonly quantity: {
    readonly atoms: string;
    readonly scale: number;
  };
  readonly valuation: {
    readonly minor: string;
    readonly currency: string;
  } | null;
}

export interface CryptoSummaryAddressInput {
  readonly archivedAt: string | null;
  readonly valuation: {
    readonly minor: string;
    readonly currency: string;
  } | null;
}

export interface CryptoSummaryAssetPriceInput {
  readonly coingeckoId: string;
  readonly visibility: Visibility;
  readonly currency: string;
  readonly spotQuote: {
    readonly value: { readonly n: string; readonly d: string };
    readonly currency: string;
  } | null;
}

export interface CryptoHoldingsSummary {
  readonly manualTotalMinor: bigint;
  readonly manualOpenAssetCount: number;
  readonly manualValuedCount: number;
  readonly manualUnvaluedCount: number;
  readonly manualAllClosed: boolean;
  readonly observedTotalMinor: bigint;
  readonly observedValuedCount: number;
}

function scaleAtoms(atoms: bigint, fromScale: number, toScale: number): bigint {
  if (fromScale === toScale) return atoms;
  if (toScale > fromScale) {
    return atoms * 10n ** BigInt(toScale - fromScale);
  }
  return atoms / 10n ** BigInt(fromScale - toScale);
}

/**
 * Computes net open manual crypto holdings value by aggregating net open balance
 * per (scope, chain, coingeckoId): buys/deposits add to quantity, sells/withdrawals
 * subtract from quantity, fees do not change held quantity. Closed (<= 0) balances
 * contribute 0 to open value instead of summing historical buy valuations.
 */
export function summarizeCryptoHoldings(params: {
  readonly manualPositions: readonly CryptoSummaryManualPositionInput[];
  readonly addresses: readonly CryptoSummaryAddressInput[];
  readonly assetPrices?: readonly CryptoSummaryAssetPriceInput[];
  readonly baseCurrency: string;
}): CryptoHoldingsSummary {
  const { manualPositions, addresses, assetPrices = [], baseCurrency } = params;
  const normalizedBase = normalizeCurrency(baseCurrency);

  // Index spot quotes in baseCurrency by visibility:coingeckoId and by coingeckoId fallback
  const quoteByScopeCoin = new Map<
    string,
    { readonly n: bigint; readonly d: bigint }
  >();
  const quoteByCoin = new Map<
    string,
    { readonly n: bigint; readonly d: bigint }
  >();
  for (const series of assetPrices) {
    if (!series.spotQuote) continue;
    if (normalizeCurrency(series.spotQuote.currency) !== normalizedBase) {
      continue;
    }
    const n = BigInt(series.spotQuote.value.n);
    const d = BigInt(series.spotQuote.value.d);
    if (d <= 0n || n < 0n) continue;
    quoteByScopeCoin.set(`${series.visibility}::${series.coingeckoId}`, {
      n,
      d,
    });
    if (!quoteByCoin.has(series.coingeckoId)) {
      quoteByCoin.set(series.coingeckoId, { n, d });
    }
  }

  interface Bucket {
    readonly visibility: Visibility;
    readonly coingeckoId: string;
    scale: number;
    netAtoms: bigint;
    valuedBuyAtoms: bigint;
    valuedBuyMinor: bigint;
  }

  const buckets = new Map<string, Bucket>();
  for (const pos of manualPositions) {
    const scopeKey = pos.scopeId ?? pos.visibility;
    const key = `${scopeKey}::${pos.chain}::${pos.coingeckoId}`;
    let bucket = buckets.get(key);
    const posScale = Math.max(0, Math.min(18, pos.quantity.scale));
    if (!bucket) {
      bucket = {
        visibility: pos.visibility,
        coingeckoId: pos.coingeckoId,
        scale: posScale,
        netAtoms: 0n,
        valuedBuyAtoms: 0n,
        valuedBuyMinor: 0n,
      };
      buckets.set(key, bucket);
    } else if (posScale > bucket.scale) {
      bucket.netAtoms = scaleAtoms(bucket.netAtoms, bucket.scale, posScale);
      bucket.valuedBuyAtoms = scaleAtoms(
        bucket.valuedBuyAtoms,
        bucket.scale,
        posScale,
      );
      bucket.scale = posScale;
    }

    const posAtoms = scaleAtoms(
      BigInt(pos.quantity.atoms),
      posScale,
      bucket.scale,
    );

    if (pos.tradeKind === "buy" || pos.tradeKind === "deposit") {
      bucket.netAtoms += posAtoms;
      if (
        pos.valuation &&
        normalizeCurrency(pos.valuation.currency) === normalizedBase &&
        posAtoms > 0n
      ) {
        bucket.valuedBuyAtoms += posAtoms;
        bucket.valuedBuyMinor += BigInt(pos.valuation.minor);
      }
    } else if (pos.tradeKind === "sell" || pos.tradeKind === "withdrawal") {
      bucket.netAtoms -= posAtoms;
    }
  }

  let manualTotalMinor = 0n;
  let manualOpenAssetCount = 0;
  let manualValuedCount = 0;

  for (const bucket of buckets.values()) {
    if (bucket.netAtoms <= 0n) {
      continue;
    }
    manualOpenAssetCount += 1;

    const spotQuote =
      quoteByScopeCoin.get(`${bucket.visibility}::${bucket.coingeckoId}`) ??
      quoteByCoin.get(bucket.coingeckoId) ??
      null;

    if (spotQuote) {
      const valued = valueCryptoQtyAtQuote(
        { atoms: bucket.netAtoms, scale: bucket.scale },
        spotQuote,
        normalizedBase,
      );
      manualTotalMinor += valued.minor;
      manualValuedCount += 1;
    } else if (bucket.valuedBuyAtoms > 0n) {
      // Fallback proportional valuation when spotQuote series is unavailable but buy rows carry valuation
      const proportionalMinor =
        (bucket.netAtoms * bucket.valuedBuyMinor +
          bucket.valuedBuyAtoms / 2n) /
        bucket.valuedBuyAtoms;
      manualTotalMinor += proportionalMinor;
      manualValuedCount += 1;
    }
  }

  let observedTotalMinor = 0n;
  let observedValuedCount = 0;
  for (const addr of addresses) {
    if (
      !addr.archivedAt &&
      addr.valuation &&
      normalizeCurrency(addr.valuation.currency) === normalizedBase
    ) {
      observedTotalMinor += BigInt(addr.valuation.minor);
      observedValuedCount += 1;
    }
  }

  return {
    manualTotalMinor,
    manualOpenAssetCount,
    manualValuedCount,
    manualUnvaluedCount: Math.max(0, manualOpenAssetCount - manualValuedCount),
    manualAllClosed: manualPositions.length > 0 && manualOpenAssetCount === 0,
    observedTotalMinor,
    observedValuedCount,
  };
}
