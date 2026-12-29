import {
  assertIsoDay,
  assertPgBigInt,
  type Book,
  convertMoney,
  type Currency,
  type Day,
  DEFAULT_LOT_CALC_VERSION,
  DomainError,
  type Id,
  type Instant,
  type Money,
  normalizeCurrency,
  type PortfolioTaxWrapper,
  type PriceProvider,
  type PricedTrade,
  type Quote,
  type Ratio,
  roundRatio,
  type SplitCashInLieu,
  type SupportedCurrency,
  type Trade,
  type TradeStatus,
  ValidationError,
} from "@tresorium/core";
import type { Dispatcher } from "undici";
import {
  type FxQuote,
  type HttpGet,
  NBP_TABLE_A_SOURCE,
  NbpTableAProvider,
  reducePositiveRatio,
} from "./fx.js";

export const PL_TAX_FX_CALC_VERSION = "pl.taxfx.art11a.v1" as const;
export const PL_TAX_FX_DEFAULT_LOOKBACK_DAYS = 14 as const;

const MAX_LOOKBACK_DAYS = 93;
const POLISH_PIT_RATE_NUM = 19n;
const POLISH_PIT_RATE_DEN = 100n;

export type TaxFxMode = "ledger" | "tax" | "live";

export interface TaxMarketGapInput {
  readonly source: string;
  readonly fromCurrency: Currency;
  readonly toCurrency: Currency;
  readonly requestedDay: Day;
  readonly mode: TaxFxMode;
  readonly lastError?: string | null;
}

export type TaxMarketGapRecorder = (gap: TaxMarketGapInput) => Promise<void>;

export interface TaxFixFnOptions {
  readonly country?: string;
  readonly nbpProvider?: PriceProvider;
  readonly lookbackDays?: number;
  readonly gapRecorder?: TaxMarketGapRecorder;
  readonly now?: () => Instant;
}

export type TaxFixFn = (
  day: Day,
  from: Currency,
  to: Currency,
  mode: "tax",
  options?: TaxFixFnOptions,
) => Promise<FxQuote>;

export interface TaxSplitCashInLieuInput {
  readonly proceeds: Money;
  readonly fee?: Money | null;
  readonly taxDay?: Day | null;
  readonly feeTaxDay?: Day | null;
}

export interface TaxTradeInput extends Trade {
  readonly instrumentId?: Id | null;
  readonly feeTaxDay?: Day | null;
  readonly withholdingTax?: Money | null;
  readonly withholdingTaxDay?: Day | null;
  readonly cashInLieu?: TaxSplitCashInLieuInput | SplitCashInLieu | null;
  readonly status?: TradeStatus;
}

export type TaxFxLegName =
  | "gross"
  | "fee"
  | "withholdingTax"
  | "cashInLieuProceeds"
  | "cashInLieuFee";

export type TaxFxLegRole =
  | "revenue"
  | "cost"
  | "commission"
  | "withholding_tax"
  | "cash_flow";

export type TaxFxResolutionStatus =
  | "not_applicable"
  | "pln_passthrough"
  | "nbp_table_a"
  | "pending";

export type TaxFxPendingCode =
  | "MISSING_FIX"
  | "PROVIDER_ERROR"
  | "INVALID_PROVIDER_RESPONSE";

export interface TaxFxPendingReason {
  readonly leg: TaxFxLegName;
  readonly legTaxDay: Day;
  readonly fromCurrency: SupportedCurrency;
  readonly toCurrency: "PLN";
  readonly code: TaxFxPendingCode;
  readonly message: string;
}

export interface TaxFxLegValuation {
  readonly leg: TaxFxLegName;
  readonly role: TaxFxLegRole;
  readonly status: TaxFxResolutionStatus;
  readonly legTaxDay: Day;
  readonly originalAmount: Money | null;
  readonly plnMinor: bigint | null;
  readonly source: string | null;
  readonly tableNumber: string | null;
  readonly effectiveDay: Day | null;
  readonly rate: Ratio | null;
  readonly calcVersion: string;
  readonly pendingReason: TaxFxPendingReason | null;
}

export interface TaxPricedTrade extends PricedTrade {
  readonly feeTaxDay: Day;
  readonly withholdingTax: Money | null;
  readonly withholdingTaxDay: Day;
  readonly withholdingTaxPln: bigint | null;
  readonly withholdingFxTableNumber: string | null;
  readonly withholdingFxEffectiveDay: Day | null;
  readonly withholdingFxRate: Ratio | null;
  readonly grossFxTableNumber: string | null;
  readonly grossFxEffectiveDay: Day | null;
  readonly grossFxRate: Ratio | null;
  readonly feeFxTableNumber: string | null;
  readonly feeFxEffectiveDay: Day | null;
  readonly feeFxRate: Ratio | null;
  readonly calcVersion: string;
  readonly fxPending: boolean;
  readonly pendingReasons: readonly TaxFxPendingReason[];
  readonly legs: {
    readonly gross: TaxFxLegValuation;
    readonly fee: TaxFxLegValuation;
    readonly withholdingTax: TaxFxLegValuation;
    readonly cashInLieuProceeds: TaxFxLegValuation | null;
    readonly cashInLieuFee: TaxFxLegValuation | null;
  };
}

export interface PriceForTaxOptions {
  readonly fix?: TaxFixFn;
  readonly nbpProvider?: PriceProvider;
  readonly httpGet?: HttpGet;
  readonly nbpBaseUrl?: string;
  readonly dispatcher?: Dispatcher;
  readonly timeoutMs?: number;
  readonly lookbackDays?: number;
  readonly country?: string;
  readonly gapRecorder?: TaxMarketGapRecorder;
  readonly calcVersion?: string;
  readonly now?: () => Instant;
}

export interface PriceTradesForTaxResult {
  readonly trades: readonly TaxPricedTrade[];
  readonly fxPendingCount: number;
  readonly pendingFxTradeIds: readonly Id[];
  readonly pendingReasonsByTradeId: Readonly<
    Record<Id, readonly TaxFxPendingReason[]>
  >;
  readonly finalTaxBlocked: boolean;
  readonly taxSummaryStatus: "ready" | "pending_fx";
  readonly calcVersion: string;
}

export interface TaxBookSummary {
  readonly finalTaxBlocked: boolean;
  readonly taxSummaryStatus: "ready" | "pending_fx";
  readonly fxPendingCount: number;
  readonly openCostBasisPln: bigint | null;
  readonly realizedGrossProceedsPln: bigint | null;
  readonly realizedSellFeesPln: bigint | null;
  readonly realizedNetProceedsPln: bigint | null;
  readonly realizedCostBasisPln: bigint | null;
  readonly realizedGainPln: bigint | null;
  readonly estimatedPitTaxPln: bigint | null;
}

export type CorrectionLegName =
  | "gross"
  | "fee"
  | "cashInLieuProceeds"
  | "cashInLieuFee";

export interface FrozenTaxFxRecord {
  readonly tradeId: Id;
  readonly leg: CorrectionLegName;
  readonly tableNumber: string | null;
  readonly effectiveDay: Day | null;
  readonly rate: Ratio | null;
  readonly fxPending?: boolean;
  readonly calcVersion?: string | null;
  readonly recalcGeneration?: number | null;
}

export interface TaxFxCorrectionDiff {
  readonly tradeId: Id;
  readonly leg: CorrectionLegName;
  readonly previousTableNumber: string | null;
  readonly previousEffectiveDay: Day | null;
  readonly previousRate: Ratio | null;
  readonly nextTableNumber: string | null;
  readonly nextEffectiveDay: Day | null;
  readonly nextRate: Ratio | null;
  readonly previousCalcVersion: string | null;
  readonly nextCalcVersion: string | null;
  readonly previousGeneration: number | null;
}

class TaxFxLookupFailure extends Error {
  readonly code: TaxFxPendingCode;
  readonly recordedGap: boolean;

  constructor(
    code: TaxFxPendingCode,
    message: string,
    options: { readonly recordedGap?: boolean; readonly cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "TaxFxLookupFailure";
    this.code = code;
    this.recordedGap = Boolean(options.recordedGap);
  }
}

interface ValidatedTaxQuote {
  readonly source: string;
  readonly tableNumber: string;
  readonly effectiveDay: Day;
  readonly rate: Ratio;
  readonly quote: FxQuote;
}

type CachedQuoteResolution =
  | { readonly ok: true; readonly validated: ValidatedTaxQuote }
  | { readonly ok: false; readonly failure: TaxFxLookupFailure };

function resolveCalcVersion(raw: string | undefined): string {
  const candidate = (raw ?? PL_TAX_FX_CALC_VERSION).trim();
  if (candidate.length === 0 || candidate.length > 64) {
    throw new ValidationError("calcVersion must be between 1 and 64 characters", {
      code: "INVALID_CALC_VERSION",
    });
  }
  return candidate;
}

function resolveLookbackDays(raw: number | undefined): number {
  const lookback = raw ?? PL_TAX_FX_DEFAULT_LOOKBACK_DAYS;
  if (!Number.isSafeInteger(lookback) || lookback < 1 || lookback > MAX_LOOKBACK_DAYS) {
    throw new ValidationError(
      `lookbackDays must be an integer between 1 and ${MAX_LOOKBACK_DAYS}`,
      { code: "INVALID_LOOKBACK_DAYS" },
    );
  }
  return lookback;
}

function validateTaxCountry(raw: string | undefined): string {
  const country = (raw ?? "PL").trim().toUpperCase();
  if (country !== "PL") {
    throw new ValidationError(
      `Polish art. 11a tax FX resolver only supports country="PL", received "${country}"`,
      { code: "UNSUPPORTED_TAX_COUNTRY" },
    );
  }
  return country;
}

function validateAndNormalizeTaxQuote(
  rawQuote: Quote | FxQuote,
  fromCcy: SupportedCurrency,
  requestedDay: Day,
  lookbackDays: number,
): ValidatedTaxQuote {
  if (!rawQuote || typeof rawQuote !== "object") {
    throw new TaxFxLookupFailure(
      "INVALID_PROVIDER_RESPONSE",
      "FX provider returned an empty or non-object quote",
    );
  }
  if (rawQuote.source !== NBP_TABLE_A_SOURCE) {
    throw new TaxFxLookupFailure(
      "INVALID_PROVIDER_RESPONSE",
      `Polish tax FX strictly requires NBP Table A ("${NBP_TABLE_A_SOURCE}"), received "${String(rawQuote.source)}"`,
    );
  }
  const targetCcy = normalizeCurrency(rawQuote.currency);
  if (targetCcy !== "PLN") {
    throw new TaxFxLookupFailure(
      "INVALID_PROVIDER_RESPONSE",
      `Polish tax FX requires target currency "PLN", received "${targetCcy}"`,
    );
  }

  const maybeFx = rawQuote as Partial<FxQuote>;
  let effectiveDay: Day;
  try {
    effectiveDay =
      typeof maybeFx.effectiveDay === "string"
        ? assertIsoDay(maybeFx.effectiveDay)
        : assertIsoDay(String(rawQuote.at).slice(0, 10));
  } catch (cause) {
    throw new TaxFxLookupFailure(
      "INVALID_PROVIDER_RESPONSE",
      "NBP Table A quote has an invalid effectiveDay",
      { cause },
    );
  }

  const windowStart = Temporal.PlainDate.from(requestedDay)
    .subtract({ days: lookbackDays })
    .toString();

  // Art. 11a strict D-1 invariant: effectiveDate MUST be strictly < taxDay
  if (effectiveDay >= requestedDay) {
    throw new TaxFxLookupFailure(
      "INVALID_PROVIDER_RESPONSE",
      `NBP Table A effectiveDate (${effectiveDay}) must be strictly earlier than taxDay (${requestedDay})`,
    );
  }
  if (effectiveDay < windowStart) {
    throw new TaxFxLookupFailure(
      "MISSING_FIX",
      `NBP Table A effectiveDate (${effectiveDay}) falls outside confirmed ${lookbackDays}-day lookback window (${windowStart}..${requestedDay})`,
    );
  }

  const rawTableNo =
    typeof maybeFx.tableNumber === "string" ? maybeFx.tableNumber.trim() : "";
  if (rawTableNo.length === 0 || rawTableNo.length > 64) {
    throw new TaxFxLookupFailure(
      "INVALID_PROVIDER_RESPONSE",
      `NBP Table A quote for ${fromCcy}/PLN on ${effectiveDay} is missing a valid tableNumber`,
    );
  }

  let rate: Ratio;
  try {
    rate = reducePositiveRatio(rawQuote.value.n, rawQuote.value.d);
  } catch (cause) {
    throw new TaxFxLookupFailure(
      "INVALID_PROVIDER_RESPONSE",
      `Invalid FX ratio returned for ${fromCcy}/PLN on ${effectiveDay}`,
      { cause },
    );
  }

  return {
    source: NBP_TABLE_A_SOURCE,
    tableNumber: rawTableNo,
    effectiveDay,
    rate,
    quote: {
      instrument: `${fromCcy}/PLN`,
      currency: "PLN",
      value: rate,
      at: rawQuote.at,
      source: NBP_TABLE_A_SOURCE,
      basis: rawQuote.basis,
      effectiveDay,
      tableNumber: rawTableNo,
    },
  };
}

function classifyLookupError(err: unknown, recordedGap: boolean): TaxFxLookupFailure {
  if (err instanceof TaxFxLookupFailure) {
    return err.recordedGap === recordedGap
      ? err
      : new TaxFxLookupFailure(err.code, err.message, {
          recordedGap,
          cause: err,
        });
  }
  if (err instanceof DomainError && err.code === "MISSING_FIX") {
    return new TaxFxLookupFailure("MISSING_FIX", err.message, {
      recordedGap,
      cause: err,
    });
  }
  if (err instanceof DomainError && err.code === "INVALID_NBP_PAYLOAD") {
    return new TaxFxLookupFailure("INVALID_PROVIDER_RESPONSE", err.message, {
      recordedGap,
      cause: err,
    });
  }
  const message =
    err instanceof Error ? err.message : "FX provider lookup failed unexpectedly";
  return new TaxFxLookupFailure("PROVIDER_ERROR", message, {
    recordedGap,
    cause: err,
  });
}

function createTaxQuoteResolver(options: PriceForTaxOptions = {}) {
  const lookbackDays = resolveLookbackDays(options.lookbackDays);
  const country = validateTaxCountry(options.country);
  let lazyNbpProvider: PriceProvider | undefined = options.nbpProvider;
  const hasCustomNbpOptions =
    options.nbpProvider !== undefined ||
    options.httpGet !== undefined ||
    options.nbpBaseUrl !== undefined ||
    options.dispatcher !== undefined ||
    options.timeoutMs !== undefined;
  const cache = new Map<string, Promise<CachedQuoteResolution>>();

  const getNbpProvider = (): PriceProvider => {
    if (!lazyNbpProvider) {
      lazyNbpProvider = new NbpTableAProvider({
        ...(options.httpGet ? { httpGet: options.httpGet } : {}),
        ...(options.nbpBaseUrl ? { baseUrl: options.nbpBaseUrl } : {}),
        ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
    }
    return lazyNbpProvider;
  };

  const resolveUncached = async (
    fromCcy: SupportedCurrency,
    requestedDay: Day,
  ): Promise<CachedQuoteResolution> => {
    let gapRecordedInsideFix = false;
    const trackedGapRecorder: TaxMarketGapRecorder | undefined = options.gapRecorder
      ? async (gap) => {
          gapRecordedInsideFix = true;
          await options.gapRecorder!(gap);
        }
      : undefined;

    try {
      let quote: Quote | FxQuote;

      if (options.fix) {
        quote = await options.fix(requestedDay, fromCcy, "PLN", "tax", {
          country,
          lookbackDays,
          ...(hasCustomNbpOptions ? { nbpProvider: getNbpProvider() } : {}),
          ...(trackedGapRecorder ? { gapRecorder: trackedGapRecorder } : {}),
          ...(options.now ? { now: options.now } : {}),
        });
      } else {
        const reqPlain = Temporal.PlainDate.from(requestedDay);
        const prevDay = reqPlain.subtract({ days: 1 }).toString();
        const windowStart = reqPlain.subtract({ days: lookbackDays }).toString();

        const historyQuotes = await getNbpProvider().history(
          fromCcy,
          "PLN",
          windowStart,
          prevDay,
        );

        let nonNbpError: TaxFxLookupFailure | null = null;
        let bestQuote: Quote | FxQuote | null = null;
        let bestDay = "";

        for (const candidate of historyQuotes) {
          if (candidate.source !== NBP_TABLE_A_SOURCE) {
            nonNbpError = new TaxFxLookupFailure(
              "INVALID_PROVIDER_RESPONSE",
              `Polish tax FX strictly requires NBP Table A ("${NBP_TABLE_A_SOURCE}"), received "${String(candidate.source)}"`,
            );
            continue;
          }
          const maybeFx = candidate as Partial<FxQuote>;
          const effDay =
            typeof maybeFx.effectiveDay === "string"
              ? assertIsoDay(maybeFx.effectiveDay)
              : assertIsoDay(String(candidate.at).slice(0, 10));

          if (effDay < windowStart || effDay >= requestedDay) {
            continue;
          }
          if (!bestQuote || effDay > bestDay) {
            bestQuote = candidate;
            bestDay = effDay;
          }
        }

        if (!bestQuote) {
          if (nonNbpError) {
            throw nonNbpError;
          }
          throw new TaxFxLookupFailure(
            "MISSING_FIX",
            `No NBP Table A fixing strictly before ${requestedDay} for ${fromCcy}/PLN within ${lookbackDays}-day window`,
          );
        }
        quote = bestQuote;
      }

      const validated = validateAndNormalizeTaxQuote(
        quote,
        fromCcy,
        requestedDay,
        lookbackDays,
      );
      return { ok: true, validated };
    } catch (err) {
      const failure = classifyLookupError(err, gapRecordedInsideFix);
      if (options.gapRecorder && !failure.recordedGap) {
        await options.gapRecorder({
          source: NBP_TABLE_A_SOURCE,
          fromCurrency: fromCcy,
          toCurrency: "PLN",
          requestedDay,
          mode: "tax",
          lastError: failure.message.slice(0, 512),
        });
      }
      return { ok: false, failure };
    }
  };

  return (
    fromCcy: SupportedCurrency,
    requestedDay: Day,
  ): Promise<CachedQuoteResolution> => {
    const key = `${fromCcy}\u0000${requestedDay}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = resolveUncached(fromCcy, requestedDay);
      cache.set(key, pending);
    }
    return pending;
  };
}

function legRoleForGross(kind: Trade["kind"]): TaxFxLegRole {
  switch (kind) {
    case "buy":
      return "cost";
    case "sell":
    case "dividend":
      return "revenue";
    default:
      return "cash_flow";
  }
}

async function resolveMoneyLeg(params: {
  readonly leg: TaxFxLegName;
  readonly role: TaxFxLegRole;
  readonly amount: Money | null | undefined;
  readonly legTaxDay: Day;
  readonly calcVersion: string;
  readonly resolveQuote: (
    fromCcy: SupportedCurrency,
    day: Day,
  ) => Promise<CachedQuoteResolution>;
}): Promise<TaxFxLegValuation> {
  if (params.amount === undefined || params.amount === null) {
    return {
      leg: params.leg,
      role: params.role,
      status: "not_applicable",
      legTaxDay: params.legTaxDay,
      originalAmount: null,
      plnMinor: null,
      source: null,
      tableNumber: null,
      effectiveDay: null,
      rate: null,
      calcVersion: params.calcVersion,
      pendingReason: null,
    };
  }

  if (typeof params.amount !== "object" || typeof params.amount.minor !== "bigint") {
    throw new ValidationError(`${params.leg}.minor must be a bigint`, {
      code: "INVALID_MONEY",
    });
  }
  const minorUnits = assertPgBigInt(params.amount.minor, `${params.leg}.minor`);
  const currency = normalizeCurrency(params.amount.currency);
  const originalAmount: Money = { minor: minorUnits, currency };

  if (currency === "PLN") {
    return {
      leg: params.leg,
      role: params.role,
      status: "pln_passthrough",
      legTaxDay: params.legTaxDay,
      originalAmount,
      plnMinor: minorUnits,
      source: "identity",
      tableNumber: null,
      effectiveDay: null,
      rate: { n: 1n, d: 1n },
      calcVersion: params.calcVersion,
      pendingReason: null,
    };
  }

  // Zero-minor foreign-currency leg (e.g., 0.00 USD commission) converts identically to 0n PLN without FX risk.
  if (minorUnits === 0n) {
    return {
      leg: params.leg,
      role: params.role,
      status: "not_applicable",
      legTaxDay: params.legTaxDay,
      originalAmount,
      plnMinor: 0n,
      source: null,
      tableNumber: null,
      effectiveDay: null,
      rate: null,
      calcVersion: params.calcVersion,
      pendingReason: null,
    };
  }

  const outcome = await params.resolveQuote(currency, params.legTaxDay);
  if (!outcome.ok) {
    return {
      leg: params.leg,
      role: params.role,
      status: "pending",
      legTaxDay: params.legTaxDay,
      originalAmount,
      plnMinor: null,
      source: null,
      tableNumber: null,
      effectiveDay: null,
      rate: null,
      calcVersion: params.calcVersion,
      pendingReason: {
        leg: params.leg,
        legTaxDay: params.legTaxDay,
        fromCurrency: currency,
        toCurrency: "PLN",
        code: outcome.failure.code,
        message: outcome.failure.message,
      },
    };
  }

  const converted = convertMoney(originalAmount, outcome.validated.quote);
  return {
    leg: params.leg,
    role: params.role,
    status: "nbp_table_a",
    legTaxDay: params.legTaxDay,
    originalAmount,
    plnMinor: converted.minor,
    source: outcome.validated.source,
    tableNumber: outcome.validated.tableNumber,
    effectiveDay: outcome.validated.effectiveDay,
    rate: outcome.validated.rate,
    calcVersion: params.calcVersion,
    pendingReason: null,
  };
}

function isPrePricedSplitCashInLieu(
  cil: TaxSplitCashInLieuInput | SplitCashInLieu,
): cil is SplitCashInLieu {
  return "proceedsPln" in cil;
}

async function priceSingleTradeWithResolver(
  event: TaxTradeInput,
  calcVersion: string,
  resolveQuote: (
    fromCcy: SupportedCurrency,
    day: Day,
  ) => Promise<CachedQuoteResolution>,
): Promise<TaxPricedTrade> {
  if (!event || typeof event !== "object") {
    throw new ValidationError("Trade event must be an object", {
      code: "INVALID_TRADE",
    });
  }

  const taxDay = assertIsoDay(event.taxDay);
  const feeTaxDay =
    event.feeTaxDay !== undefined && event.feeTaxDay !== null
      ? assertIsoDay(event.feeTaxDay)
      : taxDay;
  const withholdingTaxDay =
    event.withholdingTaxDay !== undefined && event.withholdingTaxDay !== null
      ? assertIsoDay(event.withholdingTaxDay)
      : taxDay;

  if (event.status !== undefined && event.status !== "active") {
    const emptyLeg = (
      leg: TaxFxLegName,
      role: TaxFxLegRole,
      legTaxDay: Day,
    ): TaxFxLegValuation => ({
      leg,
      role,
      status: "not_applicable",
      legTaxDay,
      originalAmount: null,
      plnMinor: null,
      source: null,
      tableNumber: null,
      effectiveDay: null,
      rate: null,
      calcVersion,
      pendingReason: null,
    });
    return {
      ...event,
      feeTaxDay,
      withholdingTax: event.withholdingTax ?? null,
      withholdingTaxDay,
      withholdingTaxPln: null,
      withholdingFxTableNumber: null,
      withholdingFxEffectiveDay: null,
      withholdingFxRate: null,
      grossPln: 0n,
      feePln: 0n,
      grossFxTableNumber: null,
      grossFxEffectiveDay: null,
      grossFxRate: null,
      feeFxTableNumber: null,
      feeFxEffectiveDay: null,
      feeFxRate: null,
      calcVersion,
      fxPending: false,
      cashInLieu: null,
      pendingReasons: [],
      legs: {
        gross: emptyLeg("gross", legRoleForGross(event.kind), taxDay),
        fee: emptyLeg("fee", "commission", feeTaxDay),
        withholdingTax: emptyLeg(
          "withholdingTax",
          "withholding_tax",
          withholdingTaxDay,
        ),
        cashInLieuProceeds: null,
        cashInLieuFee: null,
      },
    };
  }

  const grossLeg = await resolveMoneyLeg({
    leg: "gross",
    role: legRoleForGross(event.kind),
    amount: event.gross ?? null,
    legTaxDay: taxDay,
    calcVersion,
    resolveQuote,
  });

  const feeLeg = await resolveMoneyLeg({
    leg: "fee",
    role: "commission",
    amount: event.fee ?? null,
    legTaxDay: feeTaxDay,
    calcVersion,
    resolveQuote,
  });

  const withholdingLeg = await resolveMoneyLeg({
    leg: "withholdingTax",
    role: "withholding_tax",
    amount: event.withholdingTax ?? null,
    legTaxDay: withholdingTaxDay,
    calcVersion,
    resolveQuote,
  });

  let cashInLieuProceedsLeg: TaxFxLegValuation | null = null;
  let cashInLieuFeeLeg: TaxFxLegValuation | null = null;
  let cashInLieuOut: SplitCashInLieu | null = null;

  if (event.cashInLieu !== undefined && event.cashInLieu !== null) {
    if (event.kind !== "split") {
      throw new ValidationError(
        `${event.kind} event must not include cashInLieu`,
        { code: "UNEXPECTED_CASH_IN_LIEU" },
      );
    }
    if (isPrePricedSplitCashInLieu(event.cashInLieu)) {
      cashInLieuOut = event.cashInLieu;
    } else {
      const cilTaxDay =
        event.cashInLieu.taxDay !== undefined && event.cashInLieu.taxDay !== null
          ? assertIsoDay(event.cashInLieu.taxDay)
          : taxDay;
      const cilFeeTaxDay =
        event.cashInLieu.feeTaxDay !== undefined &&
        event.cashInLieu.feeTaxDay !== null
          ? assertIsoDay(event.cashInLieu.feeTaxDay)
          : event.cashInLieu.taxDay !== undefined &&
              event.cashInLieu.taxDay !== null
            ? cilTaxDay
            : feeTaxDay;

      cashInLieuProceedsLeg = await resolveMoneyLeg({
        leg: "cashInLieuProceeds",
        role: "revenue",
        amount: event.cashInLieu.proceeds,
        legTaxDay: cilTaxDay,
        calcVersion,
        resolveQuote,
      });
      cashInLieuFeeLeg = await resolveMoneyLeg({
        leg: "cashInLieuFee",
        role: "commission",
        amount: event.cashInLieu.fee ?? null,
        legTaxDay: cilFeeTaxDay,
        calcVersion,
        resolveQuote,
      });

      const cilPending =
        cashInLieuProceedsLeg.status === "pending" ||
        cashInLieuFeeLeg.status === "pending";

      cashInLieuOut = {
        proceedsPln: cashInLieuProceedsLeg.plnMinor ?? 0n,
        feePln: cashInLieuFeeLeg.plnMinor ?? 0n,
        grossFxTableNumber: cashInLieuProceedsLeg.tableNumber,
        grossFxEffectiveDay: cashInLieuProceedsLeg.effectiveDay,
        grossFxRate: cashInLieuProceedsLeg.rate,
        feeFxTableNumber: cashInLieuFeeLeg.tableNumber,
        feeFxEffectiveDay: cashInLieuFeeLeg.effectiveDay,
        feeFxRate: cashInLieuFeeLeg.rate,
        calcVersion,
        fxPending: cilPending,
      };
    }
  }

  const pendingReasons: TaxFxPendingReason[] = [];
  for (const leg of [
    grossLeg,
    feeLeg,
    withholdingLeg,
    cashInLieuProceedsLeg,
    cashInLieuFeeLeg,
  ]) {
    if (leg?.pendingReason) {
      pendingReasons.push(leg.pendingReason);
    }
  }

  const fxPending =
    pendingReasons.length > 0 || Boolean(cashInLieuOut?.fxPending);

  return {
    ...event,
    feeTaxDay,
    withholdingTax: event.withholdingTax ?? null,
    withholdingTaxDay,
    withholdingTaxPln: withholdingLeg.plnMinor,
    withholdingFxTableNumber: withholdingLeg.tableNumber,
    withholdingFxEffectiveDay: withholdingLeg.effectiveDay,
    withholdingFxRate: withholdingLeg.rate,
    grossPln: grossLeg.plnMinor ?? 0n,
    feePln: feeLeg.plnMinor ?? 0n,
    grossFxTableNumber: grossLeg.tableNumber,
    grossFxEffectiveDay: grossLeg.effectiveDay,
    grossFxRate: grossLeg.rate,
    feeFxTableNumber: feeLeg.tableNumber,
    feeFxEffectiveDay: feeLeg.effectiveDay,
    feeFxRate: feeLeg.rate,
    calcVersion,
    fxPending,
    cashInLieu: cashInLieuOut,
    pendingReasons,
    legs: {
      gross: grossLeg,
      fee: feeLeg,
      withholdingTax: withholdingLeg,
      cashInLieuProceeds: cashInLieuProceedsLeg,
      cashInLieuFee: cashInLieuFeeLeg,
    },
  };
}

/**
 * Converts a single trade event's foreign-currency legs into exact grosze (`bigint`)
 * for Polish PIT tax valuation under art. 11a:
 *
 * - Strictly selects the largest NBP Table A `effectiveDate < legTaxDay` from a
 *   confirmed complete range (never ECB, never `effectiveDate === legTaxDay`).
 * - Passes PLN amounts 1:1 with zero FX calls (`tableNumber: null`, `effectiveDay: null`, `rate: 1/1`).
 * - Separates dates per leg (`taxDay`, `feeTaxDay`, `withholdingTaxDay`, and split `cashInLieu`).
 * - On any FX provider outage, incomplete range, or missing fixing, marks `fxPending: true`
 *   with explicit `pendingReasons` and never guesses a stale rate.
 */
export async function priceForTax(
  event: TaxTradeInput,
  options: PriceForTaxOptions = {},
): Promise<TaxPricedTrade> {
  const calcVersion = resolveCalcVersion(options.calcVersion);
  const resolveQuote = createTaxQuoteResolver(options);
  return priceSingleTradeWithResolver(event, calcVersion, resolveQuote);
}

/**
 * Batch-prices a portfolio's trade events for Polish tax FIFO recomputation,
 * deduplicating `(currency, legTaxDay)` NBP Table A lookups within the run.
 */
export async function priceTradesForTax(
  events: readonly TaxTradeInput[],
  options: PriceForTaxOptions = {},
): Promise<PriceTradesForTaxResult> {
  const calcVersion = resolveCalcVersion(options.calcVersion);
  const resolveQuote = createTaxQuoteResolver(options);

  const pricedTrades: TaxPricedTrade[] = [];
  const pendingFxTradeIds: Id[] = [];
  const pendingReasonsByTradeId: Record<Id, readonly TaxFxPendingReason[]> = {};

  for (let idx = 0; idx < events.length; idx++) {
    const priced = await priceSingleTradeWithResolver(
      events[idx]!,
      calcVersion,
      resolveQuote,
    );
    pricedTrades.push(priced);
    if (priced.fxPending) {
      const keyId = priced.id ?? `idx:${idx}`;
      pendingFxTradeIds.push(keyId);
      pendingReasonsByTradeId[keyId] = priced.pendingReasons;
    }
  }

  const fxPendingCount = pendingFxTradeIds.length;
  const finalTaxBlocked = fxPendingCount > 0;
  return {
    trades: pricedTrades,
    fxPendingCount,
    pendingFxTradeIds,
    pendingReasonsByTradeId,
    finalTaxBlocked,
    taxSummaryStatus: finalTaxBlocked ? "pending_fx" : "ready",
    calcVersion,
  };
}

/**
 * Summarizes a deterministic FIFO `Book` for Polish tax reporting, strictly
 * blocking all final tax totals (`null`) whenever `fxPendingCount > 0`.
 */
export function summarizeTaxBook(
  book: Book,
  options: { readonly taxWrapper?: PortfolioTaxWrapper } = {},
): TaxBookSummary {
  const fxPendingCount = book.totals.fxPendingCount;
  if (fxPendingCount > 0) {
    return {
      finalTaxBlocked: true,
      taxSummaryStatus: "pending_fx",
      fxPendingCount,
      openCostBasisPln: null,
      realizedGrossProceedsPln: null,
      realizedSellFeesPln: null,
      realizedNetProceedsPln: null,
      realizedCostBasisPln: null,
      realizedGainPln: null,
      estimatedPitTaxPln: null,
    };
  }

  const wrapper = options.taxWrapper ?? "taxable";
  const taxableGain =
    wrapper === "taxable" && book.totals.realizedGainPln > 0n
      ? roundRatio(
          book.totals.realizedGainPln * POLISH_PIT_RATE_NUM,
          POLISH_PIT_RATE_DEN,
        )
      : 0n;

  return {
    finalTaxBlocked: false,
    taxSummaryStatus: "ready",
    fxPendingCount: 0,
    openCostBasisPln: book.totals.openCostBasisPln,
    realizedGrossProceedsPln: book.totals.realizedGrossProceedsPln,
    realizedSellFeesPln: book.totals.realizedSellFeesPln,
    realizedNetProceedsPln: book.totals.realizedNetProceedsPln,
    realizedCostBasisPln: book.totals.realizedCostBasisPln,
    realizedGainPln: book.totals.realizedGainPln,
    estimatedPitTaxPln: taxableGain,
  };
}

function normalizeRateOrNull(rate: Ratio | null | undefined): Ratio | null {
  if (!rate) return null;
  return reducePositiveRatio(rate.n, rate.d);
}

function ratesDiffer(a: Ratio, b: Ratio): boolean {
  return a.n !== b.n || a.d !== b.d;
}

/**
 * Compares previously frozen active FX provenance against newly priced trades
 * to detect any NBP rate, effectiveDate, or tableNumber revision without
 * overwriting historical lots/matches.
 */
export function detectTaxFxCorrections(
  previousFrozen: readonly FrozenTaxFxRecord[],
  nextPriced: readonly PricedTrade[],
): TaxFxCorrectionDiff[] {
  const nextByKey = new Map<
    string,
    {
      readonly tableNumber: string | null;
      readonly effectiveDay: Day | null;
      readonly rate: Ratio | null;
      readonly fxPending: boolean;
      readonly calcVersion: string | null;
    }
  >();

  for (const ev of nextPriced) {
    if (ev.status !== undefined && ev.status !== "active") continue;
    if (!ev.id) continue;

    const baseCalc = ev.calcVersion?.trim() || DEFAULT_LOT_CALC_VERSION;
    const isPending = Boolean(ev.fxPending);

    nextByKey.set(`${ev.id}\u0000gross`, {
      tableNumber: ev.grossFxTableNumber ?? null,
      effectiveDay: ev.grossFxEffectiveDay ?? null,
      rate: normalizeRateOrNull(ev.grossFxRate),
      fxPending: isPending,
      calcVersion: baseCalc,
    });
    nextByKey.set(`${ev.id}\u0000fee`, {
      tableNumber: ev.feeFxTableNumber ?? null,
      effectiveDay: ev.feeFxEffectiveDay ?? null,
      rate: normalizeRateOrNull(ev.feeFxRate),
      fxPending: isPending,
      calcVersion: baseCalc,
    });

    if (ev.cashInLieu) {
      const cilPending = Boolean(ev.cashInLieu.fxPending ?? isPending);
      const cilCalc = ev.cashInLieu.calcVersion?.trim() || baseCalc;
      nextByKey.set(`${ev.id}\u0000cashInLieuProceeds`, {
        tableNumber: ev.cashInLieu.grossFxTableNumber ?? null,
        effectiveDay: ev.cashInLieu.grossFxEffectiveDay ?? null,
        rate: normalizeRateOrNull(ev.cashInLieu.grossFxRate),
        fxPending: cilPending,
        calcVersion: cilCalc,
      });
      nextByKey.set(`${ev.id}\u0000cashInLieuFee`, {
        tableNumber: ev.cashInLieu.feeFxTableNumber ?? null,
        effectiveDay: ev.cashInLieu.feeFxEffectiveDay ?? null,
        rate: normalizeRateOrNull(ev.cashInLieu.feeFxRate),
        fxPending: cilPending,
        calcVersion: cilCalc,
      });
    }
  }

  const seenPrev = new Set<string>();
  const diffs: TaxFxCorrectionDiff[] = [];

  for (const prev of previousFrozen) {
    const key = `${prev.tradeId}\u0000${prev.leg}`;
    if (seenPrev.has(key)) continue;
    seenPrev.add(key);

    if (prev.fxPending || !prev.rate) continue;
    const prevRate = normalizeRateOrNull(prev.rate);
    if (!prevRate) continue;

    const next = nextByKey.get(key);
    if (!next || next.fxPending || !next.rate) continue;

    const prevTable = prev.tableNumber?.trim() || null;
    const nextTable = next.tableNumber?.trim() || null;
    const prevDay = prev.effectiveDay ?? null;
    const nextDay = next.effectiveDay ?? null;

    if (
      prevTable !== nextTable ||
      prevDay !== nextDay ||
      ratesDiffer(prevRate, next.rate)
    ) {
      diffs.push({
        tradeId: prev.tradeId,
        leg: prev.leg,
        previousTableNumber: prevTable,
        previousEffectiveDay: prevDay,
        previousRate: prevRate,
        nextTableNumber: nextTable,
        nextEffectiveDay: nextDay,
        nextRate: next.rate,
        previousCalcVersion: prev.calcVersion ?? null,
        nextCalcVersion: next.calcVersion,
        previousGeneration: prev.recalcGeneration ?? null,
      });
    }
  }

  diffs.sort(
    (a, b) => a.tradeId.localeCompare(b.tradeId) || a.leg.localeCompare(b.leg),
  );
  return diffs;
}
