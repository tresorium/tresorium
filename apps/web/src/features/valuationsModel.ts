export type ValuationVisibility = "private" | "shared";
export type ValuationKind = "equity" | "crypto" | "metal";
export type ValuationPriceUnit = "unit" | "troy_oz" | "gram";
export type ValuationMarketProviderId =
  | "twelvedata"
  | "coingecko"
  | "metalpriceapi";

export type ValuationByokItemStatus =
  | "refreshed"
  | "skipped_no_key"
  | "entitlement_not_in_plan"
  | "rate_limited"
  | "failed"
  | "missing_mic"
  | "deadline_exceeded";

export interface ValuationItemViewDto {
  readonly itemKey: string;
  readonly visibility: ValuationVisibility;
  readonly kind: ValuationKind;
  readonly instrument: string;
  readonly displayName: string;
  readonly symbol: string;
  readonly mic: string;
  readonly missingMic: boolean;
  readonly currency: string;
  readonly baseCurrency: string;
  readonly unit: ValuationPriceUnit;
  readonly openQtyDecimal: string;
  readonly latestPriceDecimal: string | null;
  readonly latestPriceDay: string | null;
  readonly latestSource: string | null;
  readonly daysSinceUpdate: number | null;
  readonly stale: boolean;
  readonly autoAvailable: boolean;
}

export interface ValuationFreeSourcesSummaryViewDto {
  readonly fxLatestDay: string | null;
  readonly fxForeignCurrencies: readonly string[];
  readonly goldPlLatestDay: string | null;
  readonly goldPlPriceDecimal: string | null;
  readonly activeWalletCount: number;
  readonly activeBondCount: number;
}

export interface GetValuationItemsResponseViewDto {
  readonly view: "mine" | "ours" | "all";
  readonly today: string;
  readonly baseCurrency: string;
  readonly items: readonly ValuationItemViewDto[];
  readonly freeSourcesSummary: ValuationFreeSourcesSummaryViewDto;
  readonly configuredByokProviders: readonly ValuationMarketProviderId[];
  readonly skippedItemsCount: number;
  readonly canWrite: boolean;
}

export interface ValuationBatchEntryPayload {
  readonly visibility: ValuationVisibility;
  readonly kind: ValuationKind;
  readonly instrument: string;
  readonly mic?: string;
  readonly currency: string;
  readonly priceDecimal: string;
}

export interface PostValuationsBatchPayload {
  readonly valuationDay: string;
  readonly entries: readonly ValuationBatchEntryPayload[];
}

export interface PostValuationsBatchResponseViewDto {
  readonly valuationDay: string;
  readonly savedCount: number;
  readonly unchangedCount: number;
  readonly supersededCount: number;
}

export interface RefreshFreeValuationsResponseViewDto {
  readonly refreshedAt: string;
  readonly overallStatus: "ok" | "partial" | "error";
  readonly fx: {
    readonly status: "ok" | "partial" | "skipped" | "error";
    readonly quotesSaved: number;
    readonly latestDay: string | null;
  };
  readonly goldPl: {
    readonly status: "ok" | "skipped" | "error";
    readonly latestDay: string | null;
    readonly priceDecimal: string | null;
  };
  readonly wallets: {
    readonly status: "ok" | "partial" | "skipped" | "error";
    readonly attemptedCount: number;
    readonly refreshedCount: number;
    readonly failedCount: number;
  };
  readonly bonds: {
    readonly status: "local_computed";
    readonly activeCount: number;
  };
  readonly recomputedScopes: number;
}

export interface RefreshByokItemResultViewDto {
  readonly itemKey: string;
  readonly visibility: ValuationVisibility;
  readonly kind: ValuationKind;
  readonly instrument: string;
  readonly mic: string;
  readonly currency: string;
  readonly status: ValuationByokItemStatus;
  readonly latestPriceDecimal: string | null;
  readonly latestPriceDay: string | null;
  readonly source: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export interface RefreshByokValuationsResponseViewDto {
  readonly refreshedAt: string;
  readonly refreshedCount: number;
  readonly skippedNoKeyCount: number;
  readonly entitlementLimitedCount: number;
  readonly rateLimitedCount: number;
  readonly failedCount: number;
  readonly recomputedScopes: number;
  readonly results: readonly RefreshByokItemResultViewDto[];
}

export type ParseValuationDecimalResult =
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly reason: "empty" | "invalid" | "non_positive" };

export interface PriceOutlierResult {
  readonly isOutlier: boolean;
  readonly percentDiff: number | null;
}

export type ValuationRowErrorReason =
  | "invalid"
  | "non_positive"
  | "missing_mic";

export type ConfirmedOutliersInput =
  | ReadonlySet<string>
  | Readonly<Record<string, string>>;

export type BuildBatchValuationPayloadResult =
  | {
      readonly ok: true;
      readonly payload: PostValuationsBatchPayload;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid_date"
        | "future_date"
        | "invalid_rows"
        | "duplicate_entries"
        | "unconfirmed_outliers"
        | "no_entries"
        | "too_many_entries";
      readonly rowErrors: Readonly<Record<string, ValuationRowErrorReason>>;
      readonly unconfirmedOutlierKeys: readonly string[];
      readonly duplicateKeys: readonly string[];
    };

export const MAX_BATCH_VALUATION_ENTRIES = 200;

const SIGNED_DECIMAL_RE = /^([+-])?(\d+)(?:[.,](\d+))?$/;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Losslessly parses user-entered decimal strings (accepting `"412,50"`,
 * `"1 234,56"`, NBSP/narrow NBSP grouping, `"412.50"`) without touching
 * IEEE-754 floats. Rejects empty, zero/negative (`<= 0`), or malformed strings.
 */
export function parseValuationDecimalInput(
  raw: string,
): ParseValuationDecimalResult {
  if (typeof raw !== "string") {
    return { ok: false, reason: "invalid" };
  }
  const compact = raw.trim().replace(/[ \u00A0\u202F]+/g, "");
  if (compact.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (compact.length > 64) {
    return { ok: false, reason: "invalid" };
  }
  if (compact.includes(",") && compact.includes(".")) {
    return { ok: false, reason: "invalid" };
  }

  const match = SIGNED_DECIMAL_RE.exec(compact);
  if (!match) {
    return { ok: false, reason: "invalid" };
  }

  const sign = match[1];
  const intPart = match[2] ?? "0";
  const fracPart = match[3];

  if (sign === "-") {
    return { ok: false, reason: "non_positive" };
  }

  const combinedDigits = fracPart !== undefined ? `${intPart}${fracPart}` : intPart;
  if (BigInt(combinedDigits) <= 0n) {
    return { ok: false, reason: "non_positive" };
  }

  const cleanInt = intPart.replace(/^0+(?=\d)/, "");
  const normalized =
    fracPart !== undefined ? `${cleanInt}.${fracPart}` : cleanInt;

  return { ok: true, normalized };
}

function normalizedDecimalToScaledRatio(normalized: string): {
  readonly n: bigint;
  readonly d: bigint;
} {
  const dotIdx = normalized.indexOf(".");
  if (dotIdx === -1) {
    return { n: BigInt(normalized), d: 1n };
  }
  const intPart = normalized.slice(0, dotIdx);
  const fracPart = normalized.slice(dotIdx + 1);
  return {
    n: BigInt(`${intPart}${fracPart}`),
    d: 10n ** BigInt(fracPart.length),
  };
}

/**
 * Exact BigInt outlier check: returns `isOutlier: true` strictly when
 * `|next - prev| / prev > 50%` (i.e. `2 * |next - prev| > prev`), avoiding
 * floating-point precision drift around boundary values.
 */
export function detectPriceOutlier(
  previousDecimal: string | null,
  nextDecimal: string,
): PriceOutlierResult {
  if (!previousDecimal) {
    return { isOutlier: false, percentDiff: null };
  }
  const parsedPrev = parseValuationDecimalInput(previousDecimal);
  const parsedNext = parseValuationDecimalInput(nextDecimal);
  if (!parsedPrev.ok || !parsedNext.ok) {
    return { isOutlier: false, percentDiff: null };
  }

  const prevRatio = normalizedDecimalToScaledRatio(parsedPrev.normalized);
  const nextRatio = normalizedDecimalToScaledRatio(parsedNext.normalized);

  const prevScaled = prevRatio.n * nextRatio.d;
  const nextScaled = nextRatio.n * prevRatio.d;
  if (prevScaled <= 0n) {
    return { isOutlier: false, percentDiff: null };
  }

  const diff = nextScaled - prevScaled;
  const absDiff = diff < 0n ? -diff : diff;
  const isOutlier = absDiff * 2n > prevScaled;

  // Rounded tenths-of-a-percent display metric using exact BigInt division
  const scaledTenths =
    diff >= 0n
      ? (diff * 1000n + prevScaled / 2n) / prevScaled
      : -((-diff * 1000n + prevScaled / 2n) / prevScaled);

  const maxDisplayTenths = 999_999_999n;
  const clampedTenths =
    scaledTenths > maxDisplayTenths
      ? maxDisplayTenths
      : scaledTenths < -maxDisplayTenths
        ? -maxDisplayTenths
        : scaledTenths;

  return {
    isOutlier,
    percentDiff: Number(clampedTenths) / 10,
  };
}

/**
 * Pure state transition when editing a valuation input draft.
 * Whenever the draft string changes, any previously confirmed outlier flag for
 * that `itemKey` is immediately cleared so stale confirmations can never carry
 * over to a newly typed price.
 */
export function updateValuationDraft(
  drafts: Readonly<Record<string, string>>,
  confirmedOutliers: Readonly<Record<string, string>>,
  itemKey: string,
  nextRaw: string,
): {
  readonly drafts: Readonly<Record<string, string>>;
  readonly confirmedOutliers: Readonly<Record<string, string>>;
} {
  const prevRaw = drafts[itemKey] ?? "";
  const nextDrafts: Record<string, string> = { ...drafts, [itemKey]: nextRaw };
  if (nextRaw === prevRaw) {
    return { drafts: nextDrafts, confirmedOutliers };
  }
  if (!(itemKey in confirmedOutliers)) {
    return { drafts: nextDrafts, confirmedOutliers };
  }
  const nextConfirmed: Record<string, string> = { ...confirmedOutliers };
  delete nextConfirmed[itemKey];
  return {
    drafts: nextDrafts,
    confirmedOutliers: nextConfirmed,
  };
}

export function isValidCalendarIsoDay(day: string): boolean {
  if (!ISO_DAY_RE.test(day)) return false;
  const [yStr, mStr, dStr] = day.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function isOutlierConfirmedForValue(
  confirmed: ConfirmedOutliersInput,
  itemKey: string,
  normalizedValue: string,
): boolean {
  if (confirmed instanceof Set) {
    return confirmed.has(itemKey);
  }
  const record = confirmed as Readonly<Record<string, string>>;
  const recorded = record[itemKey];
  if (typeof recorded !== "string") return false;
  const parsedRecorded = parseValuationDecimalInput(recorded);
  return parsedRecorded.ok && parsedRecorded.normalized === normalizedValue;
}

/**
 * Validates and builds the `POST /api/v1/valuations/batch` payload:
 * - Rejects invalid or future `valuationDay > todayIso`.
 * - Rejects any malformed or non-positive nonblank draft (never drops bad edits silently).
 * - Rejects duplicate canonical `(visibility, instrument, mic, currency)` entries.
 * - Preserves distinct `private` vs `shared` entries for identical tickers.
 * - Omits blank/whitespace-only untouched rows cleanly.
 * - Blocks submit until every >50% outlier row is confirmed for its current value.
 */
export function buildBatchValuationPayload(
  items: readonly ValuationItemViewDto[],
  drafts: Readonly<Record<string, string>>,
  confirmedOutlierKeys: ConfirmedOutliersInput,
  valuationDay: string,
  todayIso: string,
): BuildBatchValuationPayloadResult {
  const rowErrors: Record<string, ValuationRowErrorReason> = {};
  const unconfirmedOutlierKeys: string[] = [];
  const duplicateKeys: string[] = [];

  if (!isValidCalendarIsoDay(valuationDay)) {
    return {
      ok: false,
      reason: "invalid_date",
      rowErrors,
      unconfirmedOutlierKeys,
      duplicateKeys,
    };
  }
  if (isValidCalendarIsoDay(todayIso) && valuationDay > todayIso) {
    return {
      ok: false,
      reason: "future_date",
      rowErrors,
      unconfirmedOutlierKeys,
      duplicateKeys,
    };
  }

  const entries: ValuationBatchEntryPayload[] = [];
  const seenCanonicalKeys = new Set<string>();

  for (const item of items) {
    const raw = drafts[item.itemKey] ?? "";
    const parsed = parseValuationDecimalInput(raw);
    if (!parsed.ok) {
      if (parsed.reason === "empty") {
        continue;
      }
      rowErrors[item.itemKey] = parsed.reason;
      continue;
    }

    if (item.missingMic) {
      rowErrors[item.itemKey] = "missing_mic";
      continue;
    }

    const outlier = detectPriceOutlier(item.latestPriceDecimal, parsed.normalized);
    if (
      outlier.isOutlier &&
      !isOutlierConfirmedForValue(
        confirmedOutlierKeys,
        item.itemKey,
        parsed.normalized,
      )
    ) {
      unconfirmedOutlierKeys.push(item.itemKey);
    }

    const normalizedMic = item.mic.trim().toUpperCase();
    const normalizedCurrency = item.currency.trim().toUpperCase();
    const canonicalKey = `${item.visibility}|${item.instrument}|${normalizedMic}|${normalizedCurrency}`;
    if (seenCanonicalKeys.has(canonicalKey)) {
      duplicateKeys.push(item.itemKey);
      continue;
    }
    seenCanonicalKeys.add(canonicalKey);

    entries.push({
      visibility: item.visibility,
      kind: item.kind,
      instrument: item.instrument,
      ...(normalizedMic.length > 0 ? { mic: normalizedMic } : {}),
      currency: normalizedCurrency,
      priceDecimal: parsed.normalized,
    });
  }

  if (Object.keys(rowErrors).length > 0) {
    return {
      ok: false,
      reason: "invalid_rows",
      rowErrors,
      unconfirmedOutlierKeys,
      duplicateKeys,
    };
  }

  if (duplicateKeys.length > 0) {
    return {
      ok: false,
      reason: "duplicate_entries",
      rowErrors,
      unconfirmedOutlierKeys,
      duplicateKeys,
    };
  }

  if (unconfirmedOutlierKeys.length > 0) {
    return {
      ok: false,
      reason: "unconfirmed_outliers",
      rowErrors,
      unconfirmedOutlierKeys,
      duplicateKeys,
    };
  }

  if (entries.length === 0) {
    return {
      ok: false,
      reason: "no_entries",
      rowErrors,
      unconfirmedOutlierKeys,
      duplicateKeys,
    };
  }

  if (entries.length > MAX_BATCH_VALUATION_ENTRIES) {
    return {
      ok: false,
      reason: "too_many_entries",
      rowErrors,
      unconfirmedOutlierKeys,
      duplicateKeys,
    };
  }

  return {
    ok: true,
    payload: {
      valuationDay,
      entries,
    },
  };
}

/**
 * Maps backend valuation / quote error codes to localized `valuations.errors.*`
 * i18n keys with zero raw uppercase codes ever leaked into the UI.
 */
export function mapValuationErrorToKey(
  code?: string | null,
  status?: number,
): string {
  switch (code) {
    case "FUTURE_VALUATION_DAY":
      return "valuations.errors.futureDate";
    case "DUPLICATE_VALUATION_ENTRY":
      return "valuations.errors.duplicateEntries";
    case "INVALID_PRICE_DECIMAL":
      return "valuations.errors.invalidDecimal";
    case "INVALID_BATCH_SIZE":
      return "valuations.errors.invalidBatchSize";
    case "INSTRUMENT_NOT_HELD":
      return "valuations.errors.instrumentNotHeld";
    case "MISSING_MIC":
    case "INVALID_MIC":
      return "valuations.errors.missingMic";
    case "CURRENCY_MISMATCH":
    case "INVALID_CURRENCY":
      return "valuations.errors.invalidCurrency";
    case "MODULE_DISABLED":
      return "valuations.errors.moduleDisabled";
    case "FORBIDDEN":
      return "valuations.errors.forbidden";
    case "TOO_MANY_REQUESTS":
    case "RATE_LIMITED":
      return "valuations.errors.rateLimited";
    case "PUBLIC_WRITER_UNAVAILABLE":
      return "valuations.errors.writerUnavailable";
    default:
      if (status === 403) return "valuations.errors.forbidden";
      if (status === 429) return "valuations.errors.rateLimited";
      return "valuations.errors.generic";
  }
}

export function mapByokItemStatusToKey(status: ValuationByokItemStatus): string {
  switch (status) {
    case "refreshed":
      return "valuations.byokStatus.refreshed";
    case "skipped_no_key":
      return "valuations.byokStatus.skippedNoKey";
    case "entitlement_not_in_plan":
      return "valuations.byokStatus.entitlementLimited";
    case "rate_limited":
      return "valuations.byokStatus.rateLimited";
    case "missing_mic":
      return "valuations.byokStatus.missingMic";
    case "deadline_exceeded":
      return "valuations.byokStatus.deadlineExceeded";
    case "failed":
    default:
      return "valuations.byokStatus.failed";
  }
}

const KNOWN_METAL_DISPLAY_CODES = new Set(["XAU", "XAG", "XPT", "XPD"]);

/**
 * Returns a localized i18n key for canonical metal valuation rows (avoiding
 * hardcoded English labels or raw ISO metal codes in localized UIs), or `null`
 * when `item.displayName` is already a user/market asset name.
 */
export function resolveValuationItemDisplayNameKey(
  item: Pick<ValuationItemViewDto, "kind" | "instrument" | "symbol">,
): string | null {
  if (item.kind !== "metal") return null;
  if (item.instrument === "goldPL:XAU") {
    return "connections.free.goldTitle";
  }
  const normalizedSymbol = item.symbol.trim().toUpperCase();
  if (KNOWN_METAL_DISPLAY_CODES.has(normalizedSymbol)) {
    return `metals.metalNames.${normalizedSymbol}`;
  }
  return null;
}

export function resolveValuationItemDisplayName(
  item: Pick<
    ValuationItemViewDto,
    "kind" | "instrument" | "symbol" | "displayName"
  >,
  t: (key: string) => string,
): string {
  const key = resolveValuationItemDisplayNameKey(item);
  return key ? t(key) : item.displayName;
}

export type BlockingBatchValidationReason = Exclude<
  Extract<BuildBatchValuationPayloadResult, { ok: false }>["reason"],
  "no_entries"
>;

export function resolveBatchValidationErrorKey(
  reason: BlockingBatchValidationReason,
): { readonly key: string; readonly tone: "warn" | "danger" } {
  switch (reason) {
    case "unconfirmed_outliers":
      return { key: "valuations.errors.confirmOutliersFirst", tone: "warn" };
    case "invalid_rows":
      return { key: "valuations.errors.invalidRows", tone: "danger" };
    case "future_date":
      return { key: "valuations.errors.futureDate", tone: "danger" };
    case "invalid_date":
      return { key: "valuations.errors.invalidDate", tone: "danger" };
    case "duplicate_entries":
      return { key: "valuations.errors.duplicateEntries", tone: "danger" };
    case "too_many_entries":
      return { key: "valuations.errors.invalidBatchSize", tone: "danger" };
  }
}

export function resolveValuationSourceLabelKey(source: string | null): string {
  if (!source) return "valuations.sources.none";
  if (source === "manual:entry") return "valuations.sources.manualEntry";
  if (source === "manual_csv") return "valuations.sources.manualCsv";
  if (source === "nbp:gold") return "valuations.sources.nbpGold";
  if (source.startsWith("twelvedata")) return "valuations.sources.twelvedata";
  if (source.startsWith("coingecko")) return "valuations.sources.coingecko";
  if (source.startsWith("metalpriceapi")) return "valuations.sources.metalpriceapi";
  return "valuations.sources.marketFeed";
}

export const VALUATION_INVALIDATION_PREFIXES = [
  "wealth-hub-",
  "net-worth-",
  "portfolio-",
  "crypto-",
  "metals-",
  "valuations-",
  "dashboard",
] as const;

export function shouldInvalidateValuationQueryKey(
  queryKey: readonly unknown[],
): boolean {
  return queryKey.some(
    (segment) =>
      typeof segment === "string" &&
      VALUATION_INVALIDATION_PREFIXES.some((prefix) =>
        segment.startsWith(prefix),
      ),
  );
}
