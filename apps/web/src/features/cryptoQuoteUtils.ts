import type { View, Visibility } from "@tresorium/core";

export interface CryptoMarketQuoteDto {
  readonly instrument: string;
  readonly currency: string;
  readonly value: {
    readonly n: string;
    readonly d: string;
  };
  readonly decimalPrice: string;
  readonly at: string;
  readonly quotedAt: string;
  readonly fetchedAt: string;
  readonly effectiveDay: string;
  readonly source: string;
  readonly basis: "raw" | "adjusted" | "fixing";
  readonly mic: string;
  readonly interval: string;
  readonly revision: number;
  readonly delayedSeconds: number;
  readonly stale: boolean;
}

export interface CryptoAssetPriceSeriesDto {
  readonly coingeckoId: string;
  readonly canonicalInstrument: string;
  readonly visibility: Visibility;
  readonly currency: string;
  readonly spotQuote: CryptoMarketQuoteDto | null;
  readonly spotStale: boolean;
  readonly entitlementMissing: boolean;
  readonly entitlementError: string | null;
  readonly history: readonly CryptoMarketQuoteDto[];
  readonly fromCache: boolean;
  readonly refreshSkipped: boolean;
}

/**
 * Scope-aware stable React key for crypto price series cards so identical
 * coins held in private and shared scopes never collide in `view=all`.
 */
export function cryptoPriceSeriesKey(
  series: Pick<CryptoAssetPriceSeriesDto, "visibility" | "coingeckoId">,
): string {
  return `${series.visibility}:${series.coingeckoId}`;
}

const DECIMAL_STR_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

/**
 * Formats a lossless MarketQuoteDto `decimalPrice` string without rounding through
 * 2-decimal integer minor units so sub-cent crypto quotes (e.g. `0.00004251`) retain
 * full precision.
 */
export function formatQuoteDecimalPrice(
  quote: Pick<CryptoMarketQuoteDto, "decimalPrice" | "currency">,
  fmtLocale: string,
): string {
  const raw = quote.decimalPrice.trim();
  const match = DECIMAL_STR_RE.exec(raw);
  if (!match) {
    return `${raw} ${quote.currency}`;
  }
  const sign = match[1] ? "−" : "";
  const intDigits = (match[2] ?? "0").replace(/^0+/, "") || "0";
  const rawFrac = match[3] ?? "";

  const trimmedFrac = rawFrac.replace(/0+$/, "");
  const paddedFrac =
    trimmedFrac.length < 2 ? trimmedFrac.padEnd(2, "0") : trimmedFrac;

  const formattedInt = new Intl.NumberFormat(fmtLocale, {
    maximumFractionDigits: 0,
  }).format(BigInt(intDigits));

  const decimalSep =
    new Intl.NumberFormat(fmtLocale)
      .formatToParts(1.1)
      .find((p) => p.type === "decimal")?.value ?? ".";

  return `${sign}${formattedInt}${decimalSep}${paddedFrac} ${quote.currency}`;
}

export function resolveCryptoOverviewViewActive(
  visibilityState?: string,
): "true" | "false" {
  return visibilityState === "hidden" ? "false" : "true";
}

export function buildCryptoOverviewQueryParams(params: {
  readonly view: View;
  readonly baseCurrency: string;
  readonly includeArchived: boolean;
  readonly viewActive?: "true" | "false";
  readonly visibilityState?: string;
}): URLSearchParams {
  const qs = new URLSearchParams();
  qs.set("view", params.view);
  qs.set(
    "viewActive",
    params.viewActive ?? resolveCryptoOverviewViewActive(params.visibilityState),
  );
  qs.set("currency", params.baseCurrency);
  if (params.includeArchived) {
    qs.set("includeArchived", "true");
  }
  return qs;
}
