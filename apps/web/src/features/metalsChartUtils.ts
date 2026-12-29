import type {
  MetalDisplayUnit,
  MetalForm,
  PreciousMetalCode,
  View,
  Visibility,
} from "@tresorium/core";

export interface MetalRatioDto {
  readonly n: string;
  readonly d: string;
}

export interface MetalMoneyDto {
  readonly minor: string;
  readonly currency: string;
}

export interface MetalMarketQuoteDto {
  readonly instrument: string;
  readonly currency: string;
  readonly value: MetalRatioDto;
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

export interface MetalLotValuationDto {
  readonly displayCurrency: string;
  readonly displayUnit: MetalDisplayUnit;
  readonly pureMassDisplay: string;
  readonly minorPerGram: MetalRatioDto | null;
  readonly spotValue: MetalMoneyDto | null;
  readonly buybackValue: MetalMoneyDto | null;
  readonly costInDisplayCurrency: MetalMoneyDto | null;
  readonly spotGainLoss: MetalMoneyDto | null;
  readonly buybackGainLoss: MetalMoneyDto | null;
  readonly spreadCost: MetalMoneyDto | null;
  readonly fxMissing: boolean;
  readonly quoteAt: string | null;
  readonly quoteSource: string | null;
  readonly delayedSeconds: number;
  readonly stale: boolean;
}

export interface MetalLotDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly metalCode: PreciousMetalCode;
  readonly name: string;
  readonly form: MetalForm;
  readonly units: number;
  readonly unitGrossGrams: MetalRatioDto;
  readonly unitGrossGramsDecimal: string;
  readonly totalGrossGrams: MetalRatioDto;
  readonly totalGrossGramsDecimal: string;
  readonly purityPerMille: MetalRatioDto;
  readonly purityPerMilleDecimal: string;
  readonly pureGrams: MetalRatioDto;
  readonly pureGramsDecimal: string;
  readonly pureTroyOunces: MetalRatioDto;
  readonly pureTroyOuncesDecimal: string;
  readonly acquiredOn: string;
  readonly cost: MetalMoneyDto;
  readonly spreadBps: string;
  readonly notes: string | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string;
  readonly valuation: MetalLotValuationDto;
}

export interface MetalChartPointDto {
  readonly day: string;
  readonly quotedAt: string;
  readonly unitPriceDecimal: string;
  readonly unitPriceMinor: string;
  readonly source: string;
  readonly delayedSeconds: number;
}

export interface MetalPriceSeriesDto {
  readonly metalCode: PreciousMetalCode;
  readonly canonicalInstrument: string;
  readonly visibility: Visibility;
  readonly currency: string;
  readonly displayUnit: MetalDisplayUnit;
  readonly spotQuote: MetalMarketQuoteDto | null;
  readonly spotPerDisplayUnitDecimal: string | null;
  readonly spotPerDisplayUnitMinor: string | null;
  readonly delayedSeconds: number;
  readonly quotedAt: string | null;
  readonly fetchedAt: string | null;
  readonly stale: boolean;
  readonly entitlementMissing: boolean;
  readonly entitlementError: string | null;
  readonly licenseTier: string;
  readonly recommendedPollIntervalSeconds: number;
  readonly commercialUseAllowed: boolean;
  readonly attribution: string;
  readonly history: readonly MetalChartPointDto[];
  readonly fromCache: boolean;
  readonly refreshSkipped: boolean;
}

export interface NbpGoldPanelDto {
  readonly instrument: "goldPL:XAU";
  readonly source: string;
  readonly basis: "fixing";
  readonly unit: "g";
  readonly currency: "PLN";
  readonly latestQuote: MetalMarketQuoteDto | null;
  readonly history: readonly MetalMarketQuoteDto[];
  readonly stale: boolean;
  readonly fromCache: boolean;
  readonly refreshSkipped: boolean;
}

export interface MetalsByMetalSummaryDto {
  readonly metalCode: PreciousMetalCode;
  readonly pureGramsDecimal: string;
  readonly pureTroyOuncesDecimal: string;
  readonly costMinor: string | null;
  readonly spotMinor: string | null;
  readonly buybackMinor: string | null;
}

export interface MetalsOverviewSummaryDto {
  readonly lotCount: number;
  readonly valuedLotCount: number;
  readonly displayCurrency: string;
  readonly displayUnit: MetalDisplayUnit;
  readonly totalCostMinor: string | null;
  readonly totalSpotMinor: string | null;
  readonly totalBuybackMinor: string | null;
  readonly spotGainLossMinor: string | null;
  readonly buybackGainLossMinor: string | null;
  readonly totalSpreadCostMinor: string | null;
  readonly totalsByMetal: readonly MetalsByMetalSummaryDto[];
}

export interface MetalsOverviewResponseDto {
  readonly view: View;
  readonly canWrite: boolean;
  readonly displayCurrency: string;
  readonly displayUnit: MetalDisplayUnit;
  readonly selectedMetal: PreciousMetalCode;
  readonly recommendedPollIntervalSeconds: number;
  readonly lots: readonly MetalLotDto[];
  readonly summary: MetalsOverviewSummaryDto;
  readonly series: readonly MetalPriceSeriesDto[];
  readonly nbpGold: NbpGoldPanelDto;
}

const MIN_POLL_INTERVAL_MS = 15_000;
const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

/**
 * Scope-aware series selector for `Metals.tsx`: keys by `(metalCode, visibility)`
 * and exposes all distinct scopes present for the chosen metal so `view=all`
 * never collapses private and shared prices into one series.
 */
export function selectActiveMetalSeries<
  T extends {
    readonly metalCode: PreciousMetalCode;
    readonly visibility: Visibility;
  },
>(
  series: readonly T[],
  selectedMetal: PreciousMetalCode,
  selectedVisibility: Visibility | null,
): {
  readonly activeSeries: T | null;
  readonly matchingScopes: readonly Visibility[];
} {
  const matching = series.filter((s) => s.metalCode === selectedMetal);
  const matchingScopes: Visibility[] = [];
  for (const s of matching) {
    if (!matchingScopes.includes(s.visibility)) {
      matchingScopes.push(s.visibility);
    }
  }
  if (matching.length === 0) {
    return { activeSeries: series[0] ?? null, matchingScopes: [] };
  }
  const byVisibility =
    selectedVisibility !== null
      ? matching.find((s) => s.visibility === selectedVisibility) ?? null
      : null;
  return {
    activeSeries: byVisibility ?? matching[0] ?? null,
    matchingScopes,
  };
}

/** Returns `"false"` when the tab is hidden so provider polling stays paused off-screen. */
export function resolveMetalsOverviewViewActive(
  visibilityState?: string,
): "true" | "false" {
  return visibilityState === "hidden" ? "false" : "true";
}

/** Builds query parameters for `GET /api/v1/metals/overview`. */
export function buildMetalsOverviewQueryParams(params: {
  readonly view: View;
  readonly unit: MetalDisplayUnit;
  readonly currency: string;
  readonly metal: PreciousMetalCode;
  readonly includeArchived?: boolean;
  readonly viewActive?: "true" | "false";
  readonly visibilityState?: string;
}): URLSearchParams {
  const qs = new URLSearchParams();
  qs.set("view", params.view);
  qs.set("unit", params.unit);
  qs.set("currency", params.currency);
  qs.set("metal", params.metal);
  qs.set(
    "viewActive",
    params.viewActive ?? resolveMetalsOverviewViewActive(params.visibilityState),
  );
  if (params.includeArchived) {
    qs.set("includeArchived", "true");
  }
  return qs;
}

/**
 * Resolves timer interval (ms) from backend license-tier guidance, returning
 * `null` when the tab is hidden or no positive interval was given.
 */
export function resolveMetalsPollIntervalMs(
  recommendedPollIntervalSeconds: number | null | undefined,
  visibilityState?: string,
): number | null {
  if (visibilityState === "hidden") return null;
  if (
    typeof recommendedPollIntervalSeconds !== "number" ||
    !Number.isFinite(recommendedPollIntervalSeconds) ||
    recommendedPollIntervalSeconds <= 0
  ) {
    return null;
  }
  return Math.max(
    MIN_POLL_INTERVAL_MS,
    Math.trunc(recommendedPollIntervalSeconds) * 1000,
  );
}

/**
 * Converts history points to strictly ascending, unique-day Lightweight Charts
 * area-series data points, dropping non-finite entries cleanly.
 */
export function buildChartSeriesPoints(
  history: readonly MetalChartPointDto[],
): Array<{ readonly time: string; readonly value: number }> {
  const byDay = new Map<
    string,
    { readonly day: string; readonly quotedAt: string; readonly value: number }
  >();
  for (const pt of history) {
    const num = Number(pt.unitPriceDecimal);
    if (!Number.isFinite(num) || !pt.day) continue;
    const prev = byDay.get(pt.day);
    if (!prev || pt.quotedAt >= prev.quotedAt) {
      byDay.set(pt.day, { day: pt.day, quotedAt: pt.quotedAt, value: num });
    }
  }
  return [...byDay.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((entry) => ({ time: entry.day, value: entry.value }));
}

/**
 * Converts a CSS `#hex` or `rgb(...)` color token to `rgba(r, g, b, alpha)`
 * so Lightweight Charts canvas rendering always receives a supported color.
 */
export function hexOrRgbWithAlpha(
  color: string,
  alpha: number,
  fallback: string,
): string {
  const clampedAlpha = Math.max(0, Math.min(1, alpha));
  const trimmed = color.trim();
  const hexShort = /^#([0-9a-fA-F]{3})$/.exec(trimmed);
  if (hexShort) {
    const digits = hexShort[1]!;
    const r = Number.parseInt(digits[0]! + digits[0]!, 16);
    const g = Number.parseInt(digits[1]! + digits[1]!, 16);
    const b = Number.parseInt(digits[2]! + digits[2]!, 16);
    return `rgba(${r}, ${g}, ${b}, ${clampedAlpha})`;
  }
  const hexLong = /^#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/.exec(trimmed);
  if (hexLong) {
    const hex = hexLong[1]!;
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${clampedAlpha})`;
  }
  const rgbMatch =
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+\s*)?\)$/i.exec(
      trimmed,
    );
  if (rgbMatch) {
    const r = Math.min(255, Number.parseInt(rgbMatch[1]!, 10));
    const g = Math.min(255, Number.parseInt(rgbMatch[2]!, 10));
    const b = Math.min(255, Number.parseInt(rgbMatch[3]!, 10));
    return `rgba(${r}, ${g}, ${b}, ${clampedAlpha})`;
  }
  return fallback;
}

/** Formats an arbitrary-precision decimal string for display in the active locale. */
export function formatDecimalText(
  rawDecimal: string,
  fmtLocale: string,
  minFractionDigits = 2,
): string {
  const trimmed = rawDecimal.trim();
  const match = DECIMAL_RE.exec(trimmed);
  if (!match) return trimmed;
  const sign = match[1] ? "−" : "";
  const intDigits = (match[2] ?? "0").replace(/^0+/, "") || "0";
  const rawFrac = (match[3] ?? "").replace(/0+$/, "");
  const fracPart =
    rawFrac.length < minFractionDigits
      ? rawFrac.padEnd(minFractionDigits, "0")
      : rawFrac;
  const formattedInt = new Intl.NumberFormat(fmtLocale, {
    maximumFractionDigits: 0,
  }).format(BigInt(intDigits));
  if (fracPart.length === 0) {
    return `${sign}${formattedInt}`;
  }
  const decimalSep =
    new Intl.NumberFormat(fmtLocale)
      .formatToParts(1.1)
      .find((p) => p.type === "decimal")?.value ?? ".";
  return `${sign}${formattedInt}${decimalSep}${fracPart}`;
}

/**
 * Extracts an API error code from either top-level `ApiErrorSchema` payloads
 * (`{ code }`) or nested `{ error: { code } }` envelopes.
 */
export function extractApiErrorCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as { code?: unknown; error?: unknown };
  if (typeof record.code === "string" && record.code.length > 0) {
    return record.code;
  }
  if (record.error && typeof record.error === "object") {
    const nested = (record.error as { code?: unknown }).code;
    if (typeof nested === "string" && nested.length > 0) {
      return nested;
    }
  }
  return undefined;
}

/** Maps API error codes and HTTP status codes to `metals.errors.*` translation keys. */
export function buildMetalsErrorKey(code?: string, status?: number): string {
  if (code === "MODULE_DISABLED") return "metals.errors.moduleDisabled";
  if (code === "CARD_SECRET_FORBIDDEN") {
    return "metals.errors.cardSecretForbidden";
  }
  if (code === "NOT_FOUND" || status === 404) return "metals.errors.notFound";
  if (code === "FORBIDDEN" || status === 403) return "metals.errors.forbidden";
  if (code === "VALIDATION_ERROR" || status === 400 || status === 422) {
    return "metals.errors.invalidLot";
  }
  return "metals.errors.generic";
}
