import {
  assertIsoDay,
  assertPgBigInt,
  convertMoney,
  type Currency,
  type Day,
  DomainError,
  type Id,
  type Instant,
  isUuid,
  isVisibility,
  type Money,
  type MoneyTx,
  NotFoundError,
  normalizeCurrency,
  type PriceProvider,
  type Quote,
  type QuoteBasis,
  type Ratio,
  type Scope,
  type SqlQueryClient,
  type SupportedCurrency,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import {
  assertAllowedHttpsUrl,
  createUndiciHttpGet,
  decimalToRatio,
  divideRatios,
  type FxQuote,
  gcdBigInt,
  type HttpGet,
  type HttpResponse,
  invertRatio,
  NBP_ALLOWED_HOSTS,
  NBP_API_ORIGIN,
  NBP_MAX_RANGE_DAYS,
  NBP_TABLE_A_SOURCE,
  type NbpDateChunk,
  NbpTableAProvider,
  type NbpTableAProviderOptions,
  parseFxInstrument,
  reducePositiveRatio,
  splitNbpDateRange,
} from "@tresorium/country-packs/pl/fx";
import { type Dispatcher, MockAgent } from "undici";

export {
  assertAllowedHttpsUrl,
  createUndiciHttpGet,
  decimalToRatio,
  divideRatios,
  type FxQuote,
  gcdBigInt,
  type HttpGet,
  type HttpResponse,
  invertRatio,
  NBP_ALLOWED_HOSTS,
  NBP_API_ORIGIN,
  NBP_MAX_RANGE_DAYS,
  NBP_TABLE_A_SOURCE,
  type NbpDateChunk,
  NbpTableAProvider,
  type NbpTableAProviderOptions,
  parseFxInstrument,
  reducePositiveRatio,
  splitNbpDateRange,
};

export const ECB_API_ORIGIN = "https://data-api.ecb.europa.eu" as const;
export const ECB_ALLOWED_HOSTS: readonly string[] = Object.freeze([
  "data-api.ecb.europa.eu",
]);
export const ECB_EXR_SOURCE = "ecb:exr" as const;
export const ECB_FALLBACK_SOURCE = "ecb:fallback" as const;
export const IDENTITY_FX_SOURCE = "identity" as const;

export const FX_MODES = ["ledger", "tax", "live"] as const;
export type FxMode = (typeof FX_MODES)[number];

const FX_MODE_SET: ReadonlySet<string> = new Set(FX_MODES);
const QUOTE_BASIS_SET: ReadonlySet<string> = new Set([
  "raw",
  "adjusted",
  "fixing",
]);
const DEFAULT_LOOKBACK_DAYS = 14;
const MAX_LAST_ERROR_LENGTH = 512;

export function isFxMode(value: unknown): value is FxMode {
  return typeof value === "string" && FX_MODE_SET.has(value);
}

export class MissingFixError extends DomainError {
  override readonly code = "MISSING_FIX" as const;
  readonly day: Day;
  readonly from: Currency;
  readonly to: Currency;
  readonly mode: FxMode;
  readonly source: string;

  constructor(params: {
    readonly day: Day;
    readonly from: Currency;
    readonly to: Currency;
    readonly mode: FxMode;
    readonly source: string;
    readonly reason?: string;
    readonly cause?: unknown;
  }) {
    const suffix = params.reason ? ` (${params.reason})` : "";
    super(
      `MISSING_FIX: No ${params.mode} FX rate available for ${params.from}/${params.to} on ${params.day} from ${params.source}${suffix}`,
      {
        statusCode: 422,
        code: "MISSING_FIX",
        details: {
          day: params.day,
          from: params.from,
          to: params.to,
          mode: params.mode,
          source: params.source,
        },
        cause: params.cause,
      },
    );
    this.day = params.day;
    this.from = params.from;
    this.to = params.to;
    this.mode = params.mode;
    this.source = params.source;
  }
}

export interface EcbExrProviderOptions {
  readonly baseUrl?: string;
  readonly allowedHosts?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly dispatcher?: Dispatcher;
  readonly httpGet?: HttpGet;
  readonly now?: () => Instant;
}

export interface MarketGapInput {
  readonly source: string;
  readonly fromCurrency: Currency;
  readonly toCurrency: Currency;
  readonly requestedDay: Day;
  readonly mode: FxMode;
  readonly lastError?: string | null;
}

export type MarketGapRecorder = (gap: MarketGapInput) => Promise<void>;

export interface FixOptions {
  readonly country?: string;
  readonly nbpProvider?: PriceProvider;
  readonly ecbProvider?: PriceProvider;
  readonly liveProvider?: PriceProvider;
  readonly lookbackDays?: number;
  readonly db?: MoneyTx;
  readonly gapRecorder?: MarketGapRecorder;
  readonly now?: () => Instant;
}

export interface RecordFxSnapshotParams {
  readonly sourceMoney: Money;
  readonly quote: Quote | FxQuote;
  readonly requestedDay: Day;
  readonly mode: FxMode;
}

export interface FxSnapshotRecord extends Money {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
  readonly source: string;
  readonly tableNumber: string | null;
  readonly effectiveDay: Day;
  readonly requestedDay: Day;
  readonly mode: FxMode;
  readonly basis: QuoteBasis;
  readonly fromCurrency: SupportedCurrency;
  readonly toCurrency: SupportedCurrency;
  readonly rate: Ratio;
  readonly sourceMinor: bigint;
  readonly baseMinor: bigint;
  readonly minor: bigint;
  readonly currency: SupportedCurrency;
  readonly quotedAt: Instant;
  readonly createdAt: Instant;
  readonly revision: bigint;
}

function getQueryClient(tx: MoneyTx): SqlQueryClient {
  if ("client" in tx && tx.client && typeof tx.client.query === "function") {
    return tx.client;
  }
  if ("query" in tx && typeof tx.query === "function") {
    return tx;
  }
  throw new TypeError("Invalid transaction handle: expected a SQL query client");
}

function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (csvText[i + 1] === "\n") {
        i++;
      }
      row.push(field);
      field = "";
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new DomainError("Malformed ECB EXR CSV: unterminated quoted field", {
      statusCode: 502,
      code: "INVALID_ECB_PAYLOAD",
    });
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) {
      rows.push(row);
    }
  }

  return rows;
}

function parseEcbCsvObservations(
  csvText: string,
): Map<Day, Map<string, Ratio>> {
  const trimmed = csvText.replace(/^\uFEFF/, "").trim();
  if (trimmed.length === 0) {
    return new Map();
  }

  const rows = parseCsvRows(trimmed);
  if (rows.length === 0) {
    return new Map();
  }

  const header = rows[0]!.map((col) => col.trim().toUpperCase());
  const currencyIdx = header.indexOf("CURRENCY");
  const denomIdx = header.indexOf("CURRENCY_DENOM");
  const periodIdx = header.indexOf("TIME_PERIOD");
  const obsIdx = header.indexOf("OBS_VALUE");
  const typeIdx = header.indexOf("EXR_TYPE");

  if (
    currencyIdx < 0 ||
    denomIdx < 0 ||
    periodIdx < 0 ||
    obsIdx < 0
  ) {
    throw new DomainError(
      "ECB EXR CSV missing required columns (CURRENCY, CURRENCY_DENOM, TIME_PERIOD, OBS_VALUE)",
      { statusCode: 502, code: "INVALID_ECB_PAYLOAD" },
    );
  }

  const byDate = new Map<Day, Map<string, Ratio>>();

  for (let i = 1; i < rows.length; i++) {
    const cols = rows[i]!;
    const rawCurrency = (cols[currencyIdx] ?? "").trim().toUpperCase();
    const rawDenom = (cols[denomIdx] ?? "").trim().toUpperCase();
    const rawPeriod = (cols[periodIdx] ?? "").trim();
    const rawObs = (cols[obsIdx] ?? "").trim();
    const rawType = typeIdx >= 0 ? (cols[typeIdx] ?? "").trim().toUpperCase() : "SP00";

    if (rawObs.length === 0) {
      // ECB emits blank OBS_VALUE on bank holidays / missing observations
      continue;
    }
    if (rawDenom !== "EUR") {
      throw new DomainError(
        `Unexpected ECB EXR CURRENCY_DENOM "${rawDenom}"; expected "EUR"`,
        { statusCode: 502, code: "INVALID_ECB_PAYLOAD" },
      );
    }
    if (rawType.length > 0 && rawType !== "SP00") {
      continue;
    }
    if (!/^[A-Z]{3}$/.test(rawCurrency)) {
      throw new DomainError(
        `Invalid ECB EXR currency code "${rawCurrency}"`,
        { statusCode: 502, code: "INVALID_ECB_PAYLOAD" },
      );
    }

    let day: Day;
    try {
      day = assertIsoDay(rawPeriod);
    } catch (cause) {
      throw new DomainError(`Invalid ECB EXR TIME_PERIOD "${rawPeriod}"`, {
        statusCode: 502,
        code: "INVALID_ECB_PAYLOAD",
        cause,
      });
    }

    let ratio: Ratio;
    try {
      ratio = decimalToRatio(rawObs);
    } catch (cause) {
      throw new DomainError(
        `Invalid ECB EXR OBS_VALUE "${rawObs}" for ${rawCurrency} on ${day}`,
        { statusCode: 502, code: "INVALID_ECB_PAYLOAD", cause },
      );
    }

    let dayMap = byDate.get(day);
    if (!dayMap) {
      dayMap = new Map<string, Ratio>();
      byDate.set(day, dayMap);
    }
    dayMap.set(rawCurrency, ratio);
  }

  return byDate;
}

function buildEcbQuoteForDay(
  day: Day,
  dayRates: ReadonlyMap<string, Ratio>,
  from: SupportedCurrency,
  to: SupportedCurrency,
  at: Instant,
  basis: QuoteBasis,
): FxQuote | null {
  let value: Ratio;

  if (from === to) {
    value = { n: 1n, d: 1n };
  } else if (from === "EUR") {
    // ECB quotes foreign currency units per 1 EUR -> EUR -> X = obs(X)
    const obsTo = dayRates.get(to);
    if (!obsTo) return null;
    value = obsTo;
  } else if (to === "EUR") {
    // 1 EUR = obs(from) [from] -> 1 [from] = 1 / obs(from) EUR
    const obsFrom = dayRates.get(from);
    if (!obsFrom) return null;
    value = invertRatio(obsFrom);
  } else {
    // Cross-rate strictly from the same TIME_PERIOD:
    // 1 EUR = obs(from) [from] = obs(to) [to] => 1 [from] = (obs(to) / obs(from)) [to]
    const obsFrom = dayRates.get(from);
    const obsTo = dayRates.get(to);
    if (!obsFrom || !obsTo) return null;
    value = divideRatios(obsTo, obsFrom);
  }

  return {
    instrument: `${from}/${to}`,
    currency: to,
    value,
    at,
    source: ECB_EXR_SOURCE,
    basis,
    effectiveDay: day,
    tableNumber: null,
  };
}

function buildEcbSeriesCurrencies(
  from: SupportedCurrency,
  to: SupportedCurrency,
): string {
  if (from === "EUR") return to;
  if (to === "EUR") return from;
  return [from, to].sort().join("+");
}

/**
 * European Central Bank (ECB) EXR daily reference exchange rate provider.
 *
 * - Fetches `EXR/D.{CURRENCY}.EUR.SP00.A` in `csvdata` format.
 * - Interprets `OBS_VALUE` as exact decimal foreign currency units per 1 EUR (zero floats).
 * - Computes cross-rates strictly on matching `TIME_PERIOD` dates.
 */
export function createOfflineMockAgent(): MockAgent {
  const agent = new MockAgent();
  agent.disableNetConnect();
  return agent;
}

export class EcbExrProvider implements PriceProvider {
  readonly id = "ecb-exr" as const;
  readonly version = "1.0.0" as const;
  readonly source = ECB_EXR_SOURCE;

  private readonly baseUrl: string;
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly httpGet: HttpGet;
  private readonly now: () => Instant;

  constructor(options: EcbExrProviderOptions = {}) {
    const allowedList = options.allowedHosts ?? ECB_ALLOWED_HOSTS;
    this.allowedHosts = new Set(allowedList.map((h) => h.trim().toLowerCase()));
    const validatedOrigin = assertAllowedHttpsUrl(
      options.baseUrl ?? ECB_API_ORIGIN,
      this.allowedHosts,
    );
    this.baseUrl = validatedOrigin.origin;
    this.now = options.now ?? (() => new Date().toISOString());
    this.httpGet =
      options.httpGet ??
      createUndiciHttpGet({
        allowedHosts: [...this.allowedHosts],
        ...(options.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
        ...(options.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes }
          : {}),
        ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      });
  }

  private async fetchCsv(url: string): Promise<Map<Day, Map<string, Ratio>>> {
    assertAllowedHttpsUrl(url, this.allowedHosts);
    const res = await this.httpGet(url, { accept: "text/csv" });
    if (res.status === 404) {
      return new Map();
    }
    if (res.status < 200 || res.status >= 300) {
      throw new DomainError(
        `ECB EXR request failed with HTTP ${res.status}`,
        {
          statusCode: 502,
          code: "ECB_HTTP_ERROR",
          details: { status: res.status, url },
        },
      );
    }
    return parseEcbCsvObservations(res.text);
  }

  async spot(instrument: string, currency: Currency): Promise<FxQuote> {
    const { from, to } = parseFxInstrument(instrument, currency);
    const currentInstant = this.now();
    if (from === to) {
      return {
        instrument: `${from}/${to}`,
        currency: to,
        value: { n: 1n, d: 1n },
        at: currentInstant,
        source: IDENTITY_FX_SOURCE,
        basis: "fixing",
        effectiveDay: assertIsoDay(currentInstant.slice(0, 10)),
        tableNumber: null,
      };
    }

    const series = buildEcbSeriesCurrencies(from, to);
    const url = `${this.baseUrl}/service/data/EXR/D.${series}.EUR.SP00.A?lastNObservations=5&format=csvdata`;
    const byDate = await this.fetchCsv(url);
    const sortedDaysDesc = [...byDate.keys()].sort((a, b) =>
      b.localeCompare(a),
    );

    for (const day of sortedDaysDesc) {
      const dayRates = byDate.get(day)!;
      const quote = buildEcbQuoteForDay(
        day,
        dayRates,
        from,
        to,
        currentInstant,
        "fixing",
      );
      if (quote) {
        return quote;
      }
    }

    throw new MissingFixError({
      day: assertIsoDay(currentInstant.slice(0, 10)),
      from,
      to,
      mode: "live",
      source: this.source,
      reason: "ECB EXR returned no latest matching observation",
    });
  }

  async history(
    instrument: string,
    currency: Currency,
    from: Day,
    to: Day,
  ): Promise<FxQuote[]> {
    const { from: fromCcy, to: toCcy } = parseFxInstrument(
      instrument,
      currency,
    );
    const startDay = assertIsoDay(from);
    const endDay = assertIsoDay(to);
    if (
      Temporal.PlainDate.compare(
        Temporal.PlainDate.from(startDay),
        Temporal.PlainDate.from(endDay),
      ) > 0
    ) {
      throw new ValidationError(
        `Invalid date range: from (${startDay}) must be <= to (${endDay})`,
        { code: "INVALID_DATE_RANGE" },
      );
    }

    if (fromCcy === toCcy) {
      return [
        {
          instrument: `${fromCcy}/${toCcy}`,
          currency: toCcy,
          value: { n: 1n, d: 1n },
          at: `${endDay}T15:00:00.000Z`,
          source: IDENTITY_FX_SOURCE,
          basis: "fixing",
          effectiveDay: endDay,
          tableNumber: null,
        },
      ];
    }

    const series = buildEcbSeriesCurrencies(fromCcy, toCcy);
    const url = `${this.baseUrl}/service/data/EXR/D.${series}.EUR.SP00.A?startPeriod=${startDay}&endPeriod=${endDay}&format=csvdata`;
    const byDate = await this.fetchCsv(url);

    const quotes: FxQuote[] = [];
    const sortedDaysAsc = [...byDate.keys()].sort((a, b) => a.localeCompare(b));
    for (const day of sortedDaysAsc) {
      if (day < startDay || day > endDay) continue;
      const dayRates = byDate.get(day)!;
      const quote = buildEcbQuoteForDay(
        day,
        dayRates,
        fromCcy,
        toCcy,
        `${day}T15:00:00.000Z`,
        "fixing",
      );
      if (quote) {
        quotes.push(quote);
      }
    }
    return quotes;
  }
}

/**
 * Converts an exact minor-unit `Money` amount into the target currency of `q`
 * using exact rational arithmetic (`bigint`), adjusting for minor-unit scale
 * differences (`currencyScale`) BEFORE rounding halves away from zero via `roundRatio`.
 */
export function convert(m: Money, q: Quote): Money {
  return convertMoney(m, q);
}

function normalizeFxQuote(quote: Quote | FxQuote): FxQuote {
  const maybeFx = quote as Partial<FxQuote>;
  const effectiveDay =
    typeof maybeFx.effectiveDay === "string"
      ? assertIsoDay(maybeFx.effectiveDay)
      : assertIsoDay(String(quote.at).slice(0, 10));
  const tableNumber =
    typeof maybeFx.tableNumber === "string" &&
    maybeFx.tableNumber.trim().length > 0
      ? maybeFx.tableNumber.trim()
      : null;

  return {
    instrument: quote.instrument,
    currency: normalizeCurrency(quote.currency),
    value: reducePositiveRatio(quote.value.n, quote.value.d),
    at: quote.at,
    source: quote.source,
    basis: quote.basis,
    effectiveDay,
    tableNumber,
  };
}

function pickLatestQuote(
  quotes: readonly FxQuote[],
  windowStart: Day,
  cutoffDay: Day,
  exclusive: boolean,
): FxQuote | null {
  let best: FxQuote | null = null;
  for (const q of quotes) {
    if (q.effectiveDay < windowStart) continue;
    const eligible = exclusive
      ? q.effectiveDay < cutoffDay
      : q.effectiveDay <= cutoffDay;
    if (!eligible) continue;
    // >= lets fresh provider quotes supersede earlier cached quotes on the same effectiveDay
    if (!best || q.effectiveDay >= best.effectiveDay) {
      best = q;
    }
  }
  return best;
}

/**
 * Upserts a public FX quote into `public.market_quotes` (worker-only write table).
 */
export async function upsertMarketQuote(
  tx: MoneyTx,
  quote: FxQuote,
): Promise<void> {
  const normalized = normalizeFxQuote(quote);
  const client = getQueryClient(tx);

  await client.query(
    `INSERT INTO public.market_quotes (
       source,
       table_number,
       license_tier,
       instrument,
       mic,
       currency,
       effective_day,
       quoted_at,
       basis,
       interval,
       value_n,
       value_d,
       revision,
       is_current,
       fetched_at
     )
     VALUES ($1, $2, 'public', $3, '', $4, $5::date, $6::timestamptz, $7, '1day', $8::numeric(78,0), $9::numeric(78,0), 1, true, now())
     ON CONFLICT (source, license_tier, instrument, mic, currency, basis, interval, effective_day)
     WHERE is_current = true AND interval = '1day'
     DO UPDATE SET
       table_number = EXCLUDED.table_number,
       quoted_at = EXCLUDED.quoted_at,
       value_n = EXCLUDED.value_n,
       value_d = EXCLUDED.value_d,
       fetched_at = now()`,
    [
      normalized.source,
      normalized.tableNumber,
      normalized.instrument,
      normalized.currency,
      normalized.effectiveDay,
      normalized.at,
      normalized.basis,
      normalized.value.n.toString(10),
      normalized.value.d.toString(10),
    ],
  );
}

async function queryCachedMarketQuote(
  tx: MoneyTx,
  params: {
    readonly sources: readonly string[];
    readonly from: SupportedCurrency;
    readonly to: SupportedCurrency;
    readonly windowStart: Day;
    readonly cutoffDay: Day;
    readonly exclusive: boolean;
    readonly basis: QuoteBasis;
  },
): Promise<FxQuote | null> {
  const client = getQueryClient(tx);
  const instrument = `${params.from}/${params.to}`;
  const comparisonOp = params.exclusive ? "<" : "<=";

  const res = await client.query(
    `SELECT
       source,
       table_number,
       instrument,
       currency,
       effective_day::text AS effective_day,
       quoted_at,
       basis,
       value_n::text AS value_n,
       value_d::text AS value_d
     FROM public.market_quotes
     WHERE source = ANY($1::text[])
       AND instrument = $2
       AND currency = $3
       AND basis = $4
       AND interval = '1day'
       AND is_current = true
       AND effective_day >= $5::date
       AND effective_day ${comparisonOp} $6::date
     ORDER BY effective_day DESC, revision DESC, quoted_at DESC
     LIMIT 1`,
    [
      [...params.sources],
      instrument,
      params.to,
      params.basis,
      params.windowStart,
      params.cutoffDay,
    ],
  );

  const row = res.rows[0];
  if (!row) return null;

  const quotedAtRaw = row.quoted_at;
  const quotedAt =
    quotedAtRaw instanceof Date
      ? quotedAtRaw.toISOString()
      : String(quotedAtRaw);

  return {
    source: String(row.source),
    tableNumber:
      typeof row.table_number === "string" && row.table_number.length > 0
        ? row.table_number
        : null,
    instrument: String(row.instrument),
    currency: normalizeCurrency(String(row.currency)),
    effectiveDay: assertIsoDay(String(row.effective_day).slice(0, 10)),
    at: quotedAt,
    basis: String(row.basis) as QuoteBasis,
    value: reducePositiveRatio(
      BigInt(String(row.value_n)),
      BigInt(String(row.value_d)),
    ),
  };
}

/**
 * Records or increments a missing FX observation in the shared `public.market_gaps`
 * backfill queue so background workers can fetch and alert on missing market data.
 */
export async function enqueueMarketGap(
  tx: MoneyTx,
  gap: MarketGapInput,
): Promise<void> {
  const fromCcy = normalizeCurrency(gap.fromCurrency);
  const toCcy = normalizeCurrency(gap.toCurrency);
  if (fromCcy === toCcy) {
    throw new ValidationError("Cannot record a market gap for identical currencies", {
      code: "INVALID_MARKET_GAP",
    });
  }
  const day = assertIsoDay(gap.requestedDay);
  if (!isFxMode(gap.mode)) {
    throw new ValidationError(`Invalid FX mode: "${String(gap.mode)}"`, {
      code: "INVALID_FX_MODE",
    });
  }
  const source = gap.source.trim();
  if (source.length === 0 || source.length > 64) {
    throw new ValidationError("Market gap source must be 1..64 characters", {
      code: "INVALID_MARKET_GAP",
    });
  }
  const truncatedError =
    typeof gap.lastError === "string" && gap.lastError.length > 0
      ? gap.lastError.slice(0, MAX_LAST_ERROR_LENGTH)
      : null;

  const client = getQueryClient(tx);
  await client.query(
    `INSERT INTO public.market_gaps (
       source,
       from_currency,
       to_currency,
       requested_day,
       mode,
       status,
       attempts,
       last_error,
       updated_at
     )
     VALUES ($1, $2, $3, $4::date, $5, 'pending', 1, $6, now())
     ON CONFLICT (source, from_currency, to_currency, requested_day, mode)
     DO UPDATE SET
       status = 'pending',
       attempts = public.market_gaps.attempts + 1,
       last_error = EXCLUDED.last_error,
       updated_at = now()`,
    [source, fromCcy, toCcy, day, gap.mode, truncatedError],
  );
}

/**
 * Resolves an FX quote for `(from -> to)` according to mode semantics:
 *
 * - Identical currencies (`from === to`): exact `1/1` identity quote (never hits providers).
 * - Non-identical currencies: NEVER defaults to rate `1`.
 * - `"ledger"`: latest fixing with `effectiveDay <= day`. For PL (default), NBP Table A
 *   first, then explicitly tagged `"ecb:fallback"`.
 * - `"tax"`: STRICTLY NBP Table A with `effectiveDay < day` (D-1 business day rule).
 *   NEVER uses `effectiveDay === day` and NEVER falls back to ECB.
 * - `"live"`: latest spot quote with current timestamp `at` (never mutates frozen snapshots).
 *
 * When required market data is missing, records a `pending` row in `public.market_gaps`
 * (if `db` or `gapRecorder` is supplied) and throws `MissingFixError` (`code: "MISSING_FIX"`).
 */
export async function fix(
  day: Day,
  from: Currency,
  to: Currency,
  mode: FxMode,
  options: FixOptions = {},
): Promise<FxQuote> {
  const requestedDay = assertIsoDay(day);
  const fromCcy = normalizeCurrency(from);
  const toCcy = normalizeCurrency(to);

  if (!isFxMode(mode)) {
    throw new ValidationError(`Invalid FX mode: "${String(mode)}"`, {
      code: "INVALID_FX_MODE",
    });
  }

  const now = options.now ?? (() => new Date().toISOString());

  // Identical currencies always resolve to exact 1/1 without external I/O
  if (fromCcy === toCcy) {
    return {
      instrument: `${fromCcy}/${toCcy}`,
      currency: toCcy,
      value: { n: 1n, d: 1n },
      at: mode === "live" ? now() : `${requestedDay}T00:00:00.000Z`,
      source: IDENTITY_FX_SOURCE,
      basis: "fixing",
      effectiveDay: requestedDay,
      tableNumber: null,
    };
  }

  const lookbackDays = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
  if (!Number.isSafeInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 93) {
    throw new ValidationError(
      "lookbackDays must be an integer between 1 and 93",
      { code: "INVALID_LOOKBACK_DAYS" },
    );
  }

  const country = (options.country ?? "PL").trim().toUpperCase();
  const getNbp = (): PriceProvider =>
    options.nbpProvider ?? new NbpTableAProvider({ now });
  const getEcb = (): PriceProvider =>
    options.ecbProvider ?? new EcbExrProvider({ now });

  const recordGapAndThrow = async (
    source: string,
    reason: string,
    cause?: unknown,
  ): Promise<never> => {
    const error = new MissingFixError({
      day: requestedDay,
      from: fromCcy,
      to: toCcy,
      mode,
      source,
      reason,
      cause,
    });
    const gap: MarketGapInput = {
      source,
      fromCurrency: fromCcy,
      toCurrency: toCcy,
      requestedDay,
      mode,
      lastError: error.message,
    };
    if (options.gapRecorder) {
      await options.gapRecorder(gap);
    } else if (options.db) {
      await enqueueMarketGap(options.db, gap);
    }
    throw error;
  };

  if (mode === "live") {
    const stampLive = (quote: Quote | FxQuote, sourceOverride?: string): FxQuote => {
      const normalized = normalizeFxQuote(quote);
      return {
        ...normalized,
        ...(sourceOverride ? { source: sourceOverride } : {}),
        ...(options.now ? { at: options.now() } : {}),
      };
    };

    if (options.liveProvider) {
      try {
        const quote = await options.liveProvider.spot(fromCcy, toCcy);
        return stampLive(quote);
      } catch (err) {
        if (
          err instanceof MissingFixError ||
          (err instanceof DomainError && err.code === "MISSING_FIX")
        ) {
          return await recordGapAndThrow("live", "Live provider has no quote", err);
        }
        throw err;
      }
    }

    if (country === "PL") {
      try {
        const nbpSpot = await getNbp().spot(fromCcy, toCcy);
        return stampLive(nbpSpot);
      } catch (err) {
        const isMissing =
          err instanceof MissingFixError ||
          (err instanceof DomainError && err.code === "MISSING_FIX");
        if (!isMissing) throw err;
      }

      try {
        const ecbSpot = await getEcb().spot(fromCcy, toCcy);
        return stampLive(ecbSpot, ECB_FALLBACK_SOURCE);
      } catch (err) {
        const isMissing =
          err instanceof MissingFixError ||
          (err instanceof DomainError && err.code === "MISSING_FIX");
        if (!isMissing) throw err;
        return await recordGapAndThrow(
          NBP_TABLE_A_SOURCE,
          "Neither NBP Table A nor ECB EXR has a live quote",
          err,
        );
      }
    }

    try {
      const ecbSpot = await getEcb().spot(fromCcy, toCcy);
      return stampLive(ecbSpot);
    } catch (err) {
      const isMissing =
        err instanceof MissingFixError ||
        (err instanceof DomainError && err.code === "MISSING_FIX");
      if (!isMissing) throw err;
      return await recordGapAndThrow(
        ECB_EXR_SOURCE,
        "ECB EXR has no live quote",
        err,
      );
    }
  }

  const requestedPlainDate = Temporal.PlainDate.from(requestedDay);
  const windowStart = requestedPlainDate
    .subtract({ days: lookbackDays })
    .toString();

  if (mode === "tax") {
    // Polish tax D-1 rule: strictly NBP Table A with effectiveDay < requestedDay. Never ECB!
    const prevDay = requestedPlainDate.subtract({ days: 1 }).toString();
    const candidates: FxQuote[] = [];

    if (options.db) {
      const cached = await queryCachedMarketQuote(options.db, {
        sources: [NBP_TABLE_A_SOURCE],
        from: fromCcy,
        to: toCcy,
        windowStart,
        cutoffDay: requestedDay,
        exclusive: true,
        basis: "fixing",
      });
      if (cached) {
        if (cached.effectiveDay === prevDay) {
          // Exact D-1 fixing already cached; no newer day strictly < requestedDay can exist
          return cached;
        }
        candidates.push(cached);
      }
    }

    const providerQuotes = await getNbp().history(
      fromCcy,
      toCcy,
      windowStart,
      prevDay,
    );
    for (const q of providerQuotes) {
      candidates.push(normalizeFxQuote(q));
    }

    const best = pickLatestQuote(candidates, windowStart, requestedDay, true);
    if (best) {
      return best;
    }

    return await recordGapAndThrow(
      NBP_TABLE_A_SOURCE,
      "No prior NBP Table A publication strictly before requested day",
    );
  }

  // mode === "ledger": latest fixing with effectiveDay <= requestedDay
  if (country === "PL") {
    const nbpCandidates: FxQuote[] = [];
    if (options.db) {
      const cachedNbp = await queryCachedMarketQuote(options.db, {
        sources: [NBP_TABLE_A_SOURCE],
        from: fromCcy,
        to: toCcy,
        windowStart,
        cutoffDay: requestedDay,
        exclusive: false,
        basis: "fixing",
      });
      if (cachedNbp) {
        if (cachedNbp.effectiveDay === requestedDay) {
          return cachedNbp;
        }
        nbpCandidates.push(cachedNbp);
      }
    }

    const nbpQuotes = await getNbp().history(
      fromCcy,
      toCcy,
      windowStart,
      requestedDay,
    );
    for (const q of nbpQuotes) {
      nbpCandidates.push(normalizeFxQuote(q));
    }

    const bestNbp = pickLatestQuote(
      nbpCandidates,
      windowStart,
      requestedDay,
      false,
    );
    if (bestNbp) {
      return bestNbp;
    }

    // Explicitly tagged ECB fallback for PL ledger when NBP lacks the pair/date
    const ecbCandidates: FxQuote[] = [];
    if (options.db) {
      const cachedEcb = await queryCachedMarketQuote(options.db, {
        sources: [ECB_EXR_SOURCE, ECB_FALLBACK_SOURCE],
        from: fromCcy,
        to: toCcy,
        windowStart,
        cutoffDay: requestedDay,
        exclusive: false,
        basis: "fixing",
      });
      if (cachedEcb) {
        if (cachedEcb.effectiveDay === requestedDay) {
          return {
            ...cachedEcb,
            source: ECB_FALLBACK_SOURCE,
          };
        }
        ecbCandidates.push(cachedEcb);
      }
    }

    const ecbQuotes = await getEcb().history(
      fromCcy,
      toCcy,
      windowStart,
      requestedDay,
    );
    for (const q of ecbQuotes) {
      ecbCandidates.push(normalizeFxQuote(q));
    }

    const bestEcb = pickLatestQuote(
      ecbCandidates,
      windowStart,
      requestedDay,
      false,
    );
    if (bestEcb) {
      return {
        ...bestEcb,
        source: ECB_FALLBACK_SOURCE,
      };
    }

    return await recordGapAndThrow(
      NBP_TABLE_A_SOURCE,
      "No NBP Table A or ECB EXR fixing on or before requested day",
    );
  }

  // Non-PL ledger: ECB EXR primary
  const ecbCandidates: FxQuote[] = [];
  if (options.db) {
    const cachedEcb = await queryCachedMarketQuote(options.db, {
      sources: [ECB_EXR_SOURCE],
      from: fromCcy,
      to: toCcy,
      windowStart,
      cutoffDay: requestedDay,
      exclusive: false,
      basis: "fixing",
    });
    if (cachedEcb) {
      if (cachedEcb.effectiveDay === requestedDay) {
        return cachedEcb;
      }
      ecbCandidates.push(cachedEcb);
    }
  }

  const ecbQuotes = await getEcb().history(
    fromCcy,
    toCcy,
    windowStart,
    requestedDay,
  );
  for (const q of ecbQuotes) {
    ecbCandidates.push(normalizeFxQuote(q));
  }

  const bestEcb = pickLatestQuote(
    ecbCandidates,
    windowStart,
    requestedDay,
    false,
  );
  if (bestEcb) {
    return bestEcb;
  }

  return await recordGapAndThrow(
    ECB_EXR_SOURCE,
    "No ECB EXR fixing on or before requested day",
  );
}

function mapSnapshotRow(row: Record<string, unknown>): FxSnapshotRecord {
  const fromCurrency = normalizeCurrency(String(row.from_currency ?? ""));
  const toCurrency = normalizeCurrency(String(row.to_currency ?? ""));
  const sourceMinor = assertPgBigInt(
    BigInt(String(row.source_minor)),
    "fx_snapshots.source_minor",
  );
  const baseMinor = assertPgBigInt(
    BigInt(String(row.base_minor)),
    "fx_snapshots.base_minor",
  );
  const rate = reducePositiveRatio(
    BigInt(String(row.rate_n)),
    BigInt(String(row.rate_d)),
  );
  const quotedAtRaw = row.quoted_at;
  const createdAtRaw = row.created_at;

  return {
    id: String(row.id),
    workspace_id: String(row.workspace_id),
    scope_id: String(row.scope_id),
    owner_user_id: String(row.owner_user_id),
    visibility: String(row.visibility) as Visibility,
    source: String(row.source),
    tableNumber:
      typeof row.table_number === "string" && row.table_number.length > 0
        ? row.table_number
        : null,
    effectiveDay: assertIsoDay(String(row.effective_day).slice(0, 10)),
    requestedDay: assertIsoDay(String(row.requested_day).slice(0, 10)),
    mode: String(row.mode) as FxMode,
    basis: String(row.basis) as QuoteBasis,
    fromCurrency,
    toCurrency,
    rate,
    sourceMinor,
    baseMinor,
    minor: baseMinor,
    currency: toCurrency,
    quotedAt:
      quotedAtRaw instanceof Date
        ? quotedAtRaw.toISOString()
        : String(quotedAtRaw),
    createdAt:
      createdAtRaw instanceof Date
        ? createdAtRaw.toISOString()
        : String(createdAtRaw),
    revision: BigInt(String(row.revision)),
  };
}

/**
 * Persists an immutable frozen FX snapshot inside an active RLS-scoped transaction.
 * Call `fix(...)` BEFORE entering `withScope(ctx, ...)` so no external HTTP runs inside the DB transaction.
 */
export async function recordFxSnapshot(
  tx: MoneyTx,
  scope: Scope,
  params: RecordFxSnapshotParams,
): Promise<FxSnapshotRecord> {
  if (
    !scope ||
    !isUuid(scope.workspace_id) ||
    !isUuid(scope.scope_id) ||
    !isUuid(scope.owner_user_id) ||
    !isVisibility(scope.visibility)
  ) {
    throw new ValidationError("Invalid scope descriptor for FX snapshot", {
      code: "INVALID_SCOPE",
    });
  }

  const requestedDay = assertIsoDay(params.requestedDay);
  if (!isFxMode(params.mode)) {
    throw new ValidationError(`Invalid FX mode: "${String(params.mode)}"`, {
      code: "INVALID_FX_MODE",
    });
  }
  const normalizedQuote = normalizeFxQuote(params.quote);
  if (!QUOTE_BASIS_SET.has(normalizedQuote.basis)) {
    throw new ValidationError(
      `Invalid quote basis: "${String(normalizedQuote.basis)}"`,
      { code: "INVALID_QUOTE_BASIS" },
    );
  }
  const fromCurrency = normalizeCurrency(params.sourceMoney.currency);
  const converted = convert(params.sourceMoney, normalizedQuote);

  const client = getQueryClient(tx);
  const res = await client.query(
    `INSERT INTO public.fx_snapshots (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       source,
       table_number,
       effective_day,
       requested_day,
       mode,
       basis,
       from_currency,
       to_currency,
       rate_n,
       rate_d,
       source_minor,
       base_minor,
       quoted_at
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4,
       $5,
       $6,
       $7::date,
       $8::date,
       $9,
       $10,
       $11,
       $12,
       $13::numeric(78,0),
       $14::numeric(78,0),
       $15::bigint,
       $16::bigint,
       $17::timestamptz
     )
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       source,
       table_number,
       effective_day::text AS effective_day,
       requested_day::text AS requested_day,
       mode,
       basis,
       from_currency,
       to_currency,
       rate_n::text AS rate_n,
       rate_d::text AS rate_d,
       source_minor::text AS source_minor,
       base_minor::text AS base_minor,
       quoted_at,
       created_at,
       revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      normalizedQuote.source,
      normalizedQuote.tableNumber,
      normalizedQuote.effectiveDay,
      requestedDay,
      params.mode,
      normalizedQuote.basis,
      fromCurrency,
      converted.currency,
      normalizedQuote.value.n.toString(10),
      normalizedQuote.value.d.toString(10),
      params.sourceMoney.minor.toString(10),
      converted.minor.toString(10),
      normalizedQuote.at,
    ],
  );

  const row = res.rows[0];
  if (!row) {
    throw new DomainError("Failed to persist FX snapshot", {
      statusCode: 500,
      code: "FX_SNAPSHOT_INSERT_FAILED",
    });
  }
  return mapSnapshotRow(row);
}

/**
 * Loads a frozen FX snapshot by ID within the active RLS-scoped transaction.
 */
export async function getFxSnapshot(
  tx: MoneyTx,
  id: Id,
): Promise<FxSnapshotRecord> {
  if (!isUuid(id)) {
    throw new ValidationError("Invalid FX snapshot id: expected UUID", {
      code: "INVALID_FX_SNAPSHOT_ID",
    });
  }
  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       source,
       table_number,
       effective_day::text AS effective_day,
       requested_day::text AS requested_day,
       mode,
       basis,
       from_currency,
       to_currency,
       rate_n::text AS rate_n,
       rate_d::text AS rate_d,
       source_minor::text AS source_minor,
       base_minor::text AS base_minor,
       quoted_at,
       created_at,
       revision::text AS revision
     FROM public.fx_snapshots
     WHERE id = $1::uuid
     LIMIT 1`,
    [id],
  );

  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("FX snapshot not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return mapSnapshotRow(row);
}
