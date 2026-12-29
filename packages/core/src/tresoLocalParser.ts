import type { ReadonlyAiToolName } from "./aiTools.js";
import { assertNoCardSecretsInText } from "./cardSecrets.js";
import {
  assertIsoDay,
  currencyScale,
  isControlledCurrency,
  minor,
} from "./money.js";
import { addCalendarDays } from "./subscriptions.js";
import type { Day } from "./types.js";

export type TresoQuickActionId =
  | "new_expense"
  | "new_income"
  | "new_transfer"
  | "new_budget"
  | "new_goal"
  | "refresh_free_quotes"
  | "attach_receipt"
  | "report_spending"
  | "report_budgets"
  | "report_forecast";

export type ParsedLocalCommand =
  | {
      readonly kind: "expense";
      readonly amountMinor: string;
      readonly currency: string;
      readonly payee: string;
      readonly bookedOn: Day;
      readonly accountHint: string | null;
    }
  | {
      readonly kind: "income";
      readonly amountMinor: string;
      readonly currency: string;
      readonly payee: string;
      readonly bookedOn: Day;
      readonly accountHint: string | null;
    }
  | {
      readonly kind: "transfer";
      readonly amountMinor: string;
      readonly currency: string;
      readonly fromAccountHint: string;
      readonly toAccountHint: string;
      readonly bookedOn: Day;
    }
  | {
      readonly kind: "budget";
      readonly categoryHint: string;
      readonly limitMinor: string;
      readonly currency: string;
      readonly month: string | null;
    }
  | {
      readonly kind: "goal";
      readonly name: string;
      readonly targetMinor: string;
      readonly currency: string;
      readonly targetOn: Day | null;
    }
  | {
      readonly kind: "subscription";
      readonly payee: string;
      readonly amountMinor: string;
      readonly currency: string;
      readonly cadence: "weekly" | "monthly" | "quarterly" | "yearly";
      readonly nextDueOn: Day;
      readonly accountHint: string | null;
    }
  | {
      readonly kind: "manual_valuation";
      readonly assetKind: "equity" | "crypto" | "metal";
      readonly instrument: string;
      readonly priceDecimal: string;
      readonly currency: string;
      readonly valuationDay: Day;
    }
  | { readonly kind: "refresh_free_quotes" }
  | {
      readonly kind: "instant_report";
      readonly toolName: ReadonlyAiToolName;
    }
  | {
      readonly kind: "ambiguous";
      readonly suggestedQuickActions: readonly TresoQuickActionId[];
    };

export interface ParseTresoLocalCommandOptions {
  readonly today: Day;
  readonly baseCurrency: string;
  readonly locale: string;
}

const CURRENCY_ALIASES: Readonly<Record<string, string>> = {
  zł: "PLN",
  zl: "PLN",
  pln: "PLN",
  "€": "EUR",
  eur: "EUR",
  euro: "EUR",
  $: "USD",
  usd: "USD",
  "£": "GBP",
  gbp: "GBP",
  chf: "CHF",
  czk: "CZK",
  kč: "CZK",
  kc: "CZK",
};

const INSTANT_REPORTS: Readonly<Record<string, ReadonlyAiToolName>> = {
  wydatki: "get_spending_breakdown",
  spending: "get_spending_breakdown",
  expenses: "get_spending_breakdown",
  budzety: "get_budget_status",
  budgets: "get_budget_status",
  prognoza: "run_cashflow_forecast",
  forecast: "run_cashflow_forecast",
  subskrypcje: "get_subscriptions_by_card",
  subscriptions: "get_subscriptions_by_card",
  kondycja: "get_data_health",
  health: "get_data_health",
};

const REFRESH_PHRASES: ReadonlySet<string> = new Set([
  "odswiez kursy",
  "odswiez wyceny",
  "aktualizuj kursy",
  "refresh quotes",
  "refresh rates",
  "refresh",
]);

const AMOUNT_TOKEN_RE =
  /(?<![\d.,])(\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:[.,]\d+)?)(?![\d]|[.,]\d)/g;
const ISO_DAY_TOKEN_RE = /\b(\d{4}-\d{2}-\d{2})\b/;
const DMY_DAY_TOKEN_RE = /\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/;
const DM_DAY_TOKEN_RE = /(?<!\d)(\d{1,2})\.(\d{1,2})(?!\d|\.\d)/;
const ISO_MONTH_TOKEN_RE = /\b(\d{4}-(0[1-9]|1[0-2]))\b(?!-\d)/;

const RELATIVE_DAY_OFFSETS: ReadonlyArray<readonly [RegExp, number]> = [
  [/(?<![\p{L}\p{N}_])przedwczoraj(?![\p{L}\p{N}_])/iu, -2],
  [/(?<![\p{L}\p{N}_])wczoraj(?![\p{L}\p{N}_])/iu, -1],
  [/(?<![\p{L}\p{N}_])yesterday(?![\p{L}\p{N}_])/iu, -1],
  [/(?<![\p{L}\p{N}_])dzisiaj(?![\p{L}\p{N}_])/iu, 0],
  [/(?<![\p{L}\p{N}_])dziś(?![\p{L}\p{N}_])/iu, 0],
  [/(?<![\p{L}\p{N}_])dzis(?![\p{L}\p{N}_])/iu, 0],
  [/(?<![\p{L}\p{N}_])today(?![\p{L}\p{N}_])/iu, 0],
];

const PROSE_AMBIGUITY_RE =
  /\?|\b(?:porownaj|porównaj|compare|podziel|split|oraz|albo|wytlumacz|wytłumacz|explain|ile|dlaczego|why|czy)\b/iu;
const MULTI_CLAUSE_CONJUNCTION_RE = /\s+(?:i|and)\s+/iu;

function foldAscii(input: string): string {
  return input
    .toLowerCase()
    .replace(/ł/g, "l")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function suggestQuickActions(rawText: string): readonly TresoQuickActionId[] {
  const folded = foldAscii(rawText);
  const scored: Array<{ id: TresoQuickActionId; score: number }> = [
    { id: "new_expense", score: 1 },
    { id: "attach_receipt", score: 1 },
    { id: "report_spending", score: 1 },
    { id: "new_income", score: 0 },
    { id: "new_transfer", score: 0 },
    { id: "new_budget", score: 0 },
    { id: "new_goal", score: 0 },
    { id: "refresh_free_quotes", score: 0 },
    { id: "report_budgets", score: 0 },
    { id: "report_forecast", score: 0 },
  ];

  const boost = (id: TresoQuickActionId, amount: number): void => {
    const row = scored.find((item) => item.id === id);
    if (row) row.score += amount;
  };

  if (/(podziel|split|kolacj|obiad|wydatek|kup|spent|coffee|kawa)/.test(folded)) {
    boost("new_expense", 5);
  }
  if (/(paragon|faktur|receipt|invoice|rachunek)/.test(folded)) {
    boost("attach_receipt", 6);
  }
  if (/(hipotek|prognoz|forecast|porownaj|compare)/.test(folded)) {
    boost("report_forecast", 5);
    boost("report_spending", 3);
  }
  if (/(budzet|budget|limit)/.test(folded)) {
    boost("new_budget", 5);
    boost("report_budgets", 4);
  }
  if (/(cel|goal|wakacj|oszczedn)/.test(folded)) {
    boost("new_goal", 5);
  }
  if (/(przelew|transfer|mbank|pko)/.test(folded)) {
    boost("new_transfer", 5);
  }
  if (/(wyplat|pensj|przychod|income|salary)/.test(folded)) {
    boost("new_income", 5);
  }
  if (/(kurs|wycen|quote|nbp|zloto|gold|refresh|odswiez)/.test(folded)) {
    boost("refresh_free_quotes", 6);
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 3).map((item) => item.id);
}

function ambiguous(rawText: string): ParsedLocalCommand {
  return {
    kind: "ambiguous",
    suggestedQuickActions: suggestQuickActions(rawText),
  };
}

function normalizeCurrencyToken(token: string): string | null {
  const lower = token.trim().toLowerCase();
  const alias = CURRENCY_ALIASES[lower];
  if (alias) return alias;
  const upper = lower.toUpperCase();
  if (/^[A-Z]{3}$/.test(upper) && isControlledCurrency(upper)) {
    return upper;
  }
  return null;
}

function parseLocalAmountToMinor(
  rawAmount: string,
  currency: string,
): string | null {
  let cleaned = rawAmount.replace(/[ \u00a0\u202f]/g, "");
  if (cleaned.length === 0) return null;

  const scale = currencyScale(currency);
  const lastComma = cleaned.lastIndexOf(",");
  const lastDot = cleaned.lastIndexOf(".");

  if (lastComma !== -1 && lastDot !== -1) {
    const decimalPos = Math.max(lastComma, lastDot);
    const thousandsSep = decimalPos === lastComma ? /\./g : /,/g;
    const intPart = cleaned.slice(0, decimalPos).replace(thousandsSep, "");
    const fracPart = cleaned.slice(decimalPos + 1);
    if (!/^\d+$/.test(intPart) || !/^\d+$/.test(fracPart)) return null;
    if (fracPart.length > scale) return null;
    cleaned = scale === 0 ? intPart : `${intPart}.${fracPart}`;
  } else if (lastComma !== -1 || lastDot !== -1) {
    const sep = lastComma !== -1 ? "," : ".";
    const parts = cleaned.split(sep);
    if (parts.length > 2) {
      // Multiple identical separators => thousands grouping only
      if (parts.slice(1).every((p) => /^\d{3}$/.test(p)) && /^\d{1,3}$/.test(parts[0]!)) {
        cleaned = parts.join("");
      } else {
        return null;
      }
    } else {
      const intPart = parts[0]!;
      const fracPart = parts[1]!;
      if (!/^\d+$/.test(intPart) || !/^\d+$/.test(fracPart)) return null;
      if (scale === 0 && fracPart.length === 3 && intPart.length >= 1) {
        cleaned = `${intPart}${fracPart}`;
      } else if (scale > 0 && fracPart.length <= scale) {
        cleaned = `${intPart}.${fracPart}`;
      } else {
        // Reject ambiguous single-separator 3-digit fractions (e.g. "1,234" or "1.234" in PLN/USD/EUR)
        return null;
      }
    }
  }

  try {
    const parsed = minor(cleaned, currency);
    if (parsed <= 0n) return null;
    return parsed.toString(10);
  } catch {
    return null;
  }
}

interface ExtractedDateResult {
  readonly day: Day | null;
  readonly invalid: boolean;
  readonly rest: string;
}

function hasStandaloneAmountToken(text: string): boolean {
  AMOUNT_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = AMOUNT_TOKEN_RE.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const before = text.slice(0, start);
    let validBefore =
      start === 0 || /(?:^|\s)[+\-]?[€$£]?$/u.test(before);
    if (!validBefore) {
      const prefixCurrencyMatch =
        /(?:^|\s)[+\-]?(zł|zl|pln|eur|euro|usd|gbp|chf|czk|kč|kc|€|\$|£|[A-Za-z]{3})[ \u00a0]+$/iu.exec(
          before,
        );
      validBefore =
        prefixCurrencyMatch !== null &&
        normalizeCurrencyToken(prefixCurrencyMatch[1]!) !== null;
    }
    const after = text.slice(end);
    let validAfter = after.length === 0 || /^[\s,;:]/u.test(after);
    if (!validAfter) {
      const currencyMatch =
        /^[ \u00a0]*(zł|zl|pln|eur|euro|usd|gbp|chf|czk|kč|kc|€|\$|£|[A-Za-z]{3})(?=$|[\s,;:])/iu.exec(
          after,
        );
      validAfter =
        currencyMatch !== null &&
        normalizeCurrencyToken(currencyMatch[1]!) !== null;
    }
    if (validBefore && validAfter) {
      return true;
    }
  }
  return false;
}

function extractDateToken(text: string, today: Day): ExtractedDateResult {
  const isoMatch = ISO_DAY_TOKEN_RE.exec(text);
  if (isoMatch) {
    try {
      const day = assertIsoDay(isoMatch[1]!);
      const rest = `${text.slice(0, isoMatch.index)} ${text.slice(isoMatch.index + isoMatch[0].length)}`
        .replace(/\s+/g, " ")
        .trim();
      return { day, invalid: false, rest };
    } catch {
      return { day: null, invalid: true, rest: text };
    }
  }

  const dmyMatch = DMY_DAY_TOKEN_RE.exec(text);
  if (dmyMatch) {
    const dd = dmyMatch[1]!.padStart(2, "0");
    const mm = dmyMatch[2]!.padStart(2, "0");
    const yyyy = dmyMatch[3]!;
    try {
      const day = assertIsoDay(`${yyyy}-${mm}-${dd}`);
      const rest = `${text.slice(0, dmyMatch.index)} ${text.slice(dmyMatch.index + dmyMatch[0].length)}`
        .replace(/\s+/g, " ")
        .trim();
      return { day, invalid: false, rest };
    } catch {
      return { day: null, invalid: true, rest: text };
    }
  }

  // Only inspect standalone DD.MM tokens when another standalone amount token
  // exists in the string (prevents treating "25.50 coffee" or "12.10 Apteka 24h"
  // as dates).
  const dmMatch = DM_DAY_TOKEN_RE.exec(text);
  if (dmMatch) {
    const candidateRest = `${text.slice(0, dmMatch.index)} ${text.slice(dmMatch.index + dmMatch[0].length)}`
      .replace(/\s+/g, " ")
      .trim();
    const dayNum = Number.parseInt(dmMatch[1]!, 10);
    const monthNum = Number.parseInt(dmMatch[2]!, 10);
    if (
      hasStandaloneAmountToken(candidateRest) &&
      dmMatch[2]!.length === 2 &&
      dayNum >= 1 &&
      dayNum <= 31 &&
      monthNum >= 1 &&
      monthNum <= 12
    ) {
      const year = today.slice(0, 4);
      const dd = dmMatch[1]!.padStart(2, "0");
      const mm = dmMatch[2]!;
      try {
        const day = assertIsoDay(`${year}-${mm}-${dd}`);
        return { day, invalid: false, rest: candidateRest };
      } catch {
        return { day: null, invalid: true, rest: text };
      }
    }
  }

  for (const [regex, offset] of RELATIVE_DAY_OFFSETS) {
    const match = regex.exec(text);
    if (match) {
      const day = addCalendarDays(today, offset);
      const rest = `${text.slice(0, match.index)} ${text.slice(match.index + match[0].length)}`
        .replace(/\s+/g, " ")
        .trim();
      return { day, invalid: false, rest };
    }
  }

  return { day: null, invalid: false, rest: text };
}

interface ExtractedAmountResult {
  readonly amountMinor: string;
  readonly currency: string;
  readonly rest: string;
}

function extractAmountAndCurrency(
  text: string,
  baseCurrency: string,
  position: "leading" | "edge",
): ExtractedAmountResult | null {
  AMOUNT_TOKEN_RE.lastIndex = 0;
  const matches = [...text.matchAll(AMOUNT_TOKEN_RE)];
  if (matches.length === 0) return null;

  const chosen =
    position === "leading"
      ? matches[0]!
      : matches[matches.length - 1]!;

  if (position === "leading" && chosen.index !== 0) {
    // Allow a single leading currency symbol or code/alias before the number (e.g. "$25.50", "USD 15")
    const prefix = text.slice(0, chosen.index).trim();
    if (!normalizeCurrencyToken(prefix)) {
      return null;
    }
  }

  const rawNum = chosen[1]!;
  let startIdx = chosen.index!;
  let endIdx = startIdx + rawNum.length;
  let currency = baseCurrency.trim().toUpperCase();
  let prefixCurrency: string | null = null;
  let trailingCurrency: string | null = null;

  const beforeRaw = text.slice(0, startIdx);
  const beforeTrimmed = beforeRaw.trimEnd();
  if (beforeTrimmed.length > 0) {
    const symMatch = /(?:^|\s)([€$£])$/.exec(beforeTrimmed);
    if (symMatch) {
      const mapped = normalizeCurrencyToken(symMatch[1]!);
      if (mapped) {
        prefixCurrency = mapped;
        currency = mapped;
        startIdx = beforeTrimmed.length - symMatch[1]!.length;
      }
    } else if (beforeRaw.length > beforeTrimmed.length) {
      // Word/ISO currency token separated by whitespace before the number (e.g. "USD 15 kawa")
      const wordMatch =
        /(?:^|\s)(zł|zl|pln|eur|euro|usd|gbp|chf|czk|kč|kc|[A-Za-z]{3})$/iu.exec(
          beforeTrimmed,
        );
      if (wordMatch) {
        const rawTok = wordMatch[1]!;
        const mapped = normalizeCurrencyToken(rawTok);
        const tokenStart = beforeTrimmed.length - rawTok.length;
        const isKnownAlias = CURRENCY_ALIASES[rawTok.toLowerCase()] !== undefined;
        const isUppercaseIso = /^[A-Z]{3}$/.test(rawTok);
        const isAllowedInPosition =
          position === "leading" ||
          (tokenStart > 0 && (isKnownAlias || isUppercaseIso));
        if (mapped && isAllowedInPosition) {
          prefixCurrency = mapped;
          currency = mapped;
          startIdx = tokenStart;
        }
      }
    }
  }

  const afterRaw = text.slice(endIdx);
  const trailingCurrencyMatch = /^[ \u00a0]*(zł|zl|pln|eur|euro|usd|gbp|chf|czk|kč|kc|€|\$|£|[A-Za-z]{3})(?=$|[\s,;:])/iu.exec(
    afterRaw,
  );
  if (trailingCurrencyMatch) {
    const mapped = normalizeCurrencyToken(trailingCurrencyMatch[1]!);
    if (mapped) {
      trailingCurrency = mapped;
      currency = mapped;
      endIdx += trailingCurrencyMatch[0].length;
    }
  }

  if (
    prefixCurrency !== null &&
    trailingCurrency !== null &&
    prefixCurrency !== trailingCurrency
  ) {
    return null;
  }

  const amountMinor = parseLocalAmountToMinor(rawNum, currency);
  if (!amountMinor) return null;

  const rest = `${text.slice(0, startIdx)} ${text.slice(endIdx)}`
    .replace(/\s+/g, " ")
    .trim();

  return { amountMinor, currency, rest };
}

function extractTrailingAccountHint(text: string): {
  readonly payee: string;
  readonly accountHint: string | null;
} {
  const match =
    /^(.+)\s+(?:z|od|from)\s+([\p{L}\p{N}._-]+(?:\s+[\p{L}\p{N}._-]+){0,3})$/iu.exec(
      text.trim(),
    );
  if (!match) {
    return { payee: text.trim(), accountHint: null };
  }
  return {
    payee: match[1]!.trim(),
    accountHint: match[2]!.trim(),
  };
}

const SUBSCRIPTION_CADENCE_TOKENS: ReadonlyArray<
  readonly [RegExp, "weekly" | "monthly" | "quarterly" | "yearly"]
> = [
  [/(?<![\p{L}\p{N}_])(?:tygodniowo|weekly)(?![\p{L}\p{N}_])/iu, "weekly"],
  [/(?<![\p{L}\p{N}_])(?:miesięcznie|miesiecznie|monthly)(?![\p{L}\p{N}_])/iu, "monthly"],
  [/(?<![\p{L}\p{N}_])(?:kwartalnie|quarterly)(?![\p{L}\p{N}_])/iu, "quarterly"],
  [/(?<![\p{L}\p{N}_])(?:rocznie|annual|yearly)(?![\p{L}\p{N}_])/iu, "yearly"],
];

const METAL_VALUATION_ALIASES: Readonly<Record<string, string>> = {
  XAU: "XAU",
  GOLD: "XAU",
  ZLOTO: "XAU",
  XAG: "XAG",
  SILVER: "XAG",
  SREBRO: "XAG",
  XPT: "XPT",
  PLATINUM: "XPT",
  PLATYNA: "XPT",
  XPD: "XPD",
  PALLADIUM: "XPD",
  PALLAD: "XPD",
};

const CRYPTO_VALUATION_TICKERS: ReadonlySet<string> = new Set([
  "BTC",
  "ETH",
  "SOL",
  "ADA",
  "DOT",
  "XRP",
  "LTC",
  "DOGE",
  "AVAX",
  "MATIC",
  "POL",
  "LINK",
  "UNI",
  "ATOM",
  "USDC",
  "USDT",
  "BNB",
  "TON",
  "SUI",
  "TRX",
  "ARB",
  "OP",
  "XMR",
  "BCH",
]);

function detectLocaleNumberSeparators(locale: string): {
  readonly decimal: string;
  readonly group: string;
} {
  try {
    const parts = new Intl.NumberFormat(locale).formatToParts(100000.5);
    const decimal = parts.find((p) => p.type === "decimal")?.value ?? ".";
    const group = parts.find((p) => p.type === "group")?.value ?? ",";
    return { decimal, group };
  } catch {
    const lower = locale.trim().toLowerCase();
    if (
      lower.startsWith("en") ||
      lower.startsWith("ja") ||
      lower.startsWith("ko") ||
      lower.startsWith("zh") ||
      lower.startsWith("hi")
    ) {
      return { decimal: ".", group: "," };
    }
    return { decimal: ",", group: " " };
  }
}

function normalizePositiveDecimal(raw: string, locale: string): string | null {
  let cleaned = raw.replace(/[ \u00a0\u202f]/g, "");
  if (cleaned.length === 0) return null;

  const lastComma = cleaned.lastIndexOf(",");
  const lastDot = cleaned.lastIndexOf(".");
  if (lastComma !== -1 && lastDot !== -1) {
    const decPos = Math.max(lastComma, lastDot);
    const thousandsSep = decPos === lastComma ? "." : ",";
    const intRaw = cleaned.slice(0, decPos);
    const intGroups = intRaw.split(thousandsSep);
    if (
      intGroups.length < 2 ||
      !/^\d{1,3}$/.test(intGroups[0]!) ||
      !intGroups.slice(1).every((g) => /^\d{3}$/.test(g))
    ) {
      return null;
    }
    const intPart = intGroups.join("");
    const fracPart = cleaned.slice(decPos + 1);
    if (!/^\d+$/.test(intPart) || !/^\d{1,12}$/.test(fracPart)) return null;
    cleaned = `${intPart}.${fracPart}`;
  } else if (lastComma !== -1 || lastDot !== -1) {
    const sep = lastComma !== -1 ? "," : ".";
    const parts = cleaned.split(sep);
    if (parts.length > 2) {
      if (
        parts.slice(1).every((p) => /^\d{3}$/.test(p)) &&
        /^[1-9]\d{0,2}$/.test(parts[0]!)
      ) {
        cleaned = parts.join("");
      } else {
        return null;
      }
    } else {
      const intPart = parts[0]!;
      const fracPart = parts[1]!;
      if (!/^\d+$/.test(intPart) || !/^\d{1,12}$/.test(fracPart)) return null;
      if (fracPart.length === 3 && /^[1-9]\d{0,2}$/.test(intPart)) {
        const { decimal, group } = detectLocaleNumberSeparators(locale);
        if (sep === ",") {
          if (decimal === "." && group === ",") {
            // Unambiguous English-style thousands grouping (e.g. "380,000")
            cleaned = `${intPart}${fracPart}`;
          } else {
            // Ambiguous in comma-decimal locales (e.g. "380,000" could be 380.000 or 380000)
            return null;
          }
        } else {
          // sep === "."
          if (decimal === "," && group === ".") {
            // Ambiguous in dot-grouping locales (e.g. "380.000" could be 380000 or 380.000)
            return null;
          }
          cleaned = `${intPart}.${fracPart}`;
        }
      } else {
        cleaned = `${intPart}.${fracPart}`;
      }
    }
  }

  if (!/^\d+(?:\.\d{1,12})?$/.test(cleaned)) return null;
  if (/^0+(?:\.0+)?$/.test(cleaned)) return null;
  return cleaned;
}

function extractValuationPriceAndCurrency(
  text: string,
  baseCurrency: string,
  locale: string,
): {
  readonly priceDecimal: string;
  readonly currency: string;
  readonly rest: string;
} | null {
  AMOUNT_TOKEN_RE.lastIndex = 0;
  const matches = [...text.matchAll(AMOUNT_TOKEN_RE)];
  if (matches.length === 0) return null;

  const chosen = matches[matches.length - 1]!;
  const rawNum = chosen[1]!;
  let startIdx = chosen.index!;
  let endIdx = startIdx + rawNum.length;
  let currency = baseCurrency.trim().toUpperCase();
  let prefixCurrency: string | null = null;
  let trailingCurrency: string | null = null;

  const beforeRaw = text.slice(0, startIdx);
  const beforeTrimmed = beforeRaw.trimEnd();
  if (beforeTrimmed.length > 0) {
    const symMatch = /(?:^|\s)([€$£])$/.exec(beforeTrimmed);
    if (symMatch) {
      const mapped = normalizeCurrencyToken(symMatch[1]!);
      if (mapped) {
        prefixCurrency = mapped;
        currency = mapped;
        startIdx = beforeTrimmed.length - symMatch[1]!.length;
      }
    }
  }

  const afterRaw = text.slice(endIdx);
  const trailingCurrencyMatch =
    /^[ \u00a0]*(zł|zl|pln|eur|euro|usd|gbp|chf|czk|kč|kc|€|\$|£|[A-Za-z]{3})(?=$|[\s,;:])/iu.exec(
      afterRaw,
    );
  if (trailingCurrencyMatch) {
    const mapped = normalizeCurrencyToken(trailingCurrencyMatch[1]!);
    if (mapped) {
      trailingCurrency = mapped;
      currency = mapped;
      endIdx += trailingCurrencyMatch[0].length;
    }
  }

  if (
    prefixCurrency !== null &&
    trailingCurrency !== null &&
    prefixCurrency !== trailingCurrency
  ) {
    return null;
  }

  const priceDecimal = normalizePositiveDecimal(rawNum, locale);
  if (!priceDecimal) return null;

  const rest = `${text.slice(0, startIdx)} ${text.slice(endIdx)}`
    .replace(/\s+/g, " ")
    .trim();

  return { priceDecimal, currency, rest };
}

function isMultiStepProse(text: string): boolean {
  if (PROSE_AMBIGUITY_RE.test(text)) return true;
  if (MULTI_CLAUSE_CONJUNCTION_RE.test(text)) return true;
  return false;
}

/**
 * Deterministic zero-dependency Polish & English Mode A command parser.
 * Uses exact `BigInt` minor-unit math via `minor()`, rejects card secrets
 * before any parsing, and safely returns `{ kind: "ambiguous" }` on
 * multi-step prose or low-confidence inputs.
 */
export function parseTresoLocalCommand(
  rawText: string,
  options: ParseTresoLocalCommandOptions,
): ParsedLocalCommand {
  assertNoCardSecretsInText(rawText, "command");

  const today = assertIsoDay(options.today);
  const baseCurrency = options.baseCurrency.trim().toUpperCase();
  const normalized = rawText.replace(/[\u00a0\u202f]/g, " ").replace(/\s+/g, " ").trim();

  if (normalized.length === 0) {
    return ambiguous(rawText);
  }

  const folded = foldAscii(normalized);

  // 1. Free quote refresh shortcut
  if (REFRESH_PHRASES.has(folded)) {
    return { kind: "refresh_free_quotes" };
  }

  // 2. Instant read-only report shortcut (exact single word)
  const reportTool = INSTANT_REPORTS[folded];
  if (reportTool) {
    return { kind: "instant_report", toolName: reportTool };
  }

  // 3. Reject obvious multi-step prose / questions up front
  if (isMultiStepProse(normalized)) {
    return ambiguous(rawText);
  }

  // 4. Budget command: "budżet Jedzenie 1500" / "budget Groceries 1500 2026-12"
  const budgetMatch = /^(?:budżet|budzet|budget)\s+(.+)$/iu.exec(normalized);
  if (budgetMatch) {
    let body = budgetMatch[1]!.trim();
    let month: string | null = null;
    const monthMatch = ISO_MONTH_TOKEN_RE.exec(body);
    if (monthMatch) {
      month = monthMatch[1]!;
      body = `${body.slice(0, monthMatch.index)} ${body.slice(monthMatch.index + monthMatch[0].length)}`
        .replace(/\s+/g, " ")
        .trim();
    }
    const amt = extractAmountAndCurrency(body, baseCurrency, "edge");
    if (!amt || amt.rest.length === 0) return ambiguous(rawText);
    return {
      kind: "budget",
      categoryHint: amt.rest,
      limitMinor: amt.amountMinor,
      currency: amt.currency,
      month,
    };
  }

  // 5. Goal command: "cel Wakacje 8000" / "goal Vacation 8000 2027-06-01"
  const goalMatch = /^(?:cel|goal)\s+(.+)$/iu.exec(normalized);
  if (goalMatch) {
    const dateRes = extractDateToken(goalMatch[1]!.trim(), today);
    if (dateRes.invalid) return ambiguous(rawText);
    const amt = extractAmountAndCurrency(dateRes.rest, baseCurrency, "edge");
    if (!amt || amt.rest.length === 0) return ambiguous(rawText);
    return {
      kind: "goal",
      name: amt.rest,
      targetMinor: amt.amountMinor,
      currency: amt.currency,
      targetOn: dateRes.day,
    };
  }

  // 5b. Subscription command: "subskrypcja Netflix 49" / "subscription Spotify 11.99 EUR annual 2027-01-15"
  const subMatch = /^(?:subskrypcja|subscription|abonament)\s+(.+)$/iu.exec(
    normalized,
  );
  if (subMatch) {
    const dateResSub = extractDateToken(subMatch[1]!.trim(), today);
    if (dateResSub.invalid) return ambiguous(rawText);
    let body = dateResSub.rest;
    let cadence: "weekly" | "monthly" | "quarterly" | "yearly" = "monthly";
    for (const [re, cad] of SUBSCRIPTION_CADENCE_TOKENS) {
      const cadMatch = re.exec(body);
      if (cadMatch) {
        cadence = cad;
        body = `${body.slice(0, cadMatch.index)} ${body.slice(cadMatch.index + cadMatch[0].length)}`
          .replace(/\s+/g, " ")
          .trim();
        break;
      }
    }
    const { payee: withoutAccount, accountHint } =
      extractTrailingAccountHint(body);
    const amt = extractAmountAndCurrency(withoutAccount, baseCurrency, "edge");
    if (!amt || amt.rest.length === 0) return ambiguous(rawText);
    return {
      kind: "subscription",
      payee: amt.rest,
      amountMinor: amt.amountMinor,
      currency: amt.currency,
      cadence,
      nextDueOn: dateResSub.day ?? today,
      accountHint,
    };
  }

  // 5c. Manual valuation command: "wycena BTC 380000" / "valuation VWCE 125.50 EUR 2026-12-28"
  const valMatch = /^(?:wycena|valuation)\s+(.+)$/iu.exec(normalized);
  if (valMatch) {
    const dateResVal = extractDateToken(valMatch[1]!.trim(), today);
    if (dateResVal.invalid) return ambiguous(rawText);
    const priceRes = extractValuationPriceAndCurrency(
      dateResVal.rest,
      baseCurrency,
      options.locale,
    );
    if (!priceRes || priceRes.rest.length === 0) return ambiguous(rawText);
    const rawInstrument = priceRes.rest.trim();
    const foldedUpper = foldAscii(rawInstrument).toUpperCase();
    const metalCode = METAL_VALUATION_ALIASES[foldedUpper];
    const assetKind: "equity" | "crypto" | "metal" = metalCode
      ? "metal"
      : CRYPTO_VALUATION_TICKERS.has(foldedUpper)
        ? "crypto"
        : "equity";
    const instrument = metalCode ?? rawInstrument.toUpperCase();
    return {
      kind: "manual_valuation",
      assetKind,
      instrument,
      priceDecimal: priceRes.priceDecimal,
      currency: priceRes.currency,
      valuationDay: dateResVal.day ?? today,
    };
  }

  // Extract optional date token for ledger commands
  const dateRes = extractDateToken(normalized, today);
  if (dateRes.invalid) return ambiguous(rawText);
  const bookedOn = dateRes.day ?? today;
  const textWithoutDate = dateRes.rest;

  // 6. Transfer command: "przelew 1 250,50 mBank -> PKO"
  const transferMatch = /^(?:przelew|transfer)\s+(.+)$/iu.exec(textWithoutDate);
  if (transferMatch) {
    const amt = extractAmountAndCurrency(
      transferMatch[1]!.trim(),
      baseCurrency,
      "leading",
    );
    if (!amt || amt.rest.length === 0) return ambiguous(rawText);
    const routeMatch = /^(.+?)\s*(?:->|→|=>|\bdo\b|\bto\b)\s*(.+)$/iu.exec(
      amt.rest,
    );
    if (!routeMatch) return ambiguous(rawText);
    const fromAccountHint = routeMatch[1]!
      .trim()
      .replace(/^(?:z|od|from)\s+/iu, "")
      .trim();
    const toAccountHint = routeMatch[2]!.trim();
    if (!fromAccountHint || !toAccountHint) return ambiguous(rawText);
    return {
      kind: "transfer",
      amountMinor: amt.amountMinor,
      currency: amt.currency,
      fromAccountHint,
      toAccountHint,
      bookedOn,
    };
  }

  // 7. Income command: "+5000,00 wypłata" / "przychód 2400 faktura" / "income 3000 salary"
  let mode: "income" | "expense" | null = null;
  let candidate = textWithoutDate;
  const incomePrefixMatch = /^(?:przychód|przychod|wpływ|wplyw|income)\s+(.+)$/iu.exec(
    textWithoutDate,
  );
  const expensePrefixMatch = /^(?:wydatek|koszt|spent|expense)\s+(.+)$/iu.exec(
    textWithoutDate,
  );
  const signedAmountStartsWithCurrencyOrDigit = (rest: string): boolean => {
    if (/^\d/.test(rest)) return true;
    const sym = /^[€$£]\s*\d/.exec(rest);
    if (sym) return true;
    const tok = /^(zł|zl|pln|eur|euro|usd|gbp|chf|czk|kč|kc|[A-Za-z]{3})\s+\d/iu.exec(
      rest,
    );
    return tok !== null && normalizeCurrencyToken(tok[1]!) !== null;
  };
  if (incomePrefixMatch) {
    mode = "income";
    candidate = incomePrefixMatch[1]!.trim();
  } else if (
    textWithoutDate.startsWith("+") &&
    signedAmountStartsWithCurrencyOrDigit(textWithoutDate.slice(1).trim())
  ) {
    mode = "income";
    candidate = textWithoutDate.slice(1).trim();
  } else if (expensePrefixMatch) {
    mode = "expense";
    candidate = expensePrefixMatch[1]!.trim();
  } else if (
    textWithoutDate.startsWith("-") &&
    signedAmountStartsWithCurrencyOrDigit(textWithoutDate.slice(1).trim())
  ) {
    mode = "expense";
    candidate = textWithoutDate.slice(1).trim();
  } else {
    mode = "expense";
  }

  const amt = extractAmountAndCurrency(candidate, baseCurrency, "leading");
  if (!amt || amt.rest.length === 0) {
    return ambiguous(rawText);
  }

  const { payee, accountHint } = extractTrailingAccountHint(amt.rest);
  if (payee.length === 0 || payee.split(/\s+/).length > 6) {
    return ambiguous(rawText);
  }

  if (mode === "income") {
    return {
      kind: "income",
      amountMinor: amt.amountMinor,
      currency: amt.currency,
      payee,
      bookedOn,
      accountHint,
    };
  }

  return {
    kind: "expense",
    amountMinor: amt.amountMinor,
    currency: amt.currency,
    payee,
    bookedOn,
    accountHint,
  };
}

export const parseLocalTresoCommand = parseTresoLocalCommand;
