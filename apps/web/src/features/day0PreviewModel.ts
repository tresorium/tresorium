import { normalizeFingerprintText } from "@tresorium/core";

export type DryRunCategoryKey =
  | "groceries"
  | "fuel"
  | "personal_care"
  | "subscriptions"
  | "transport"
  | "dining"
  | "online_shopping"
  | "shipping"
  | "telecom"
  | "health"
  | "uncategorized";

export interface DryRunPreviewRowInput {
  readonly rowIndex: number;
  readonly decision: "import" | "duplicate" | "conflict" | "skip" | "error";
  readonly bookedOn: string | null;
  readonly amountMinor: string | null;
  readonly currency: string | null;
  readonly payee: string;
  readonly title: string;
}

export interface DryRunCategoryBucket {
  readonly categoryKey: DryRunCategoryKey;
  readonly rowCount: number;
  readonly amountMinor: bigint;
  /** Exact integer basis points out of `poolMinor` (0..10000), sharing one denominator with `savingsShareBps`. */
  readonly shareBps: number;
}

export interface DryRunImportSummary {
  readonly currency: string;
  readonly activeRowCount: number;
  readonly fromDay: string | null;
  readonly toDay: string | null;
  readonly totalInflowsMinor: bigint;
  readonly totalOutflowsMinor: bigint;
  readonly netCashflowMinor: bigint;
  readonly savingsMinor: bigint;
  readonly deficitMinor: bigint;
  /** Balanced Sankey pool: `totalInflowsMinor + deficitMinor === totalOutflowsMinor + savingsMinor`. */
  readonly poolMinor: bigint;
  /** Exact integer basis points of `savingsMinor` out of `poolMinor` (0..10000). */
  readonly savingsShareBps: number;
  readonly inflowRowCount: number;
  readonly eligibleExpenseCount: number;
  readonly matchedMerchantCount: number;
  readonly unmatchedMerchantCount: number;
  readonly ownTransferCount: number;
  readonly ownTransferVolumeMinor: bigint;
  readonly refundRowCount: number;
  readonly technicalExcludedCount: number;
  readonly excludedOtherCurrencyCount: number;
  readonly otherCurrencies: readonly string[];
  readonly categories: readonly DryRunCategoryBucket[];
}

export interface DryRunMerchantMatch {
  readonly id: string;
  readonly categoryKey: Exclude<DryRunCategoryKey, "uncategorized">;
}

const VALID_MINOR_INT_RE = /^-?\d+$/;

const DRYRUN_BANK_PREFIX_PATTERNS: readonly RegExp[] = [
  /^(?:zakup\s+przy\s+uzyciu\s+karty|zakup\s+w\s+terminalu|zakup\s+w\s+internecie|zakup\s+internetowy|zakup\s+karta|zakup\s+blik)\b\s*/,
  /^(?:platnosc\s+karta\s+(?:platnicza|debetowa|kredytowa)|platnosc\s+karta|platnosc\s+zblizeniowa|platnosc\s+mobilna|platnosc\s+w\s+internecie|platnosc\s+internetowa|platnosc\s+blik\s+w\s+internecie|platnosc\s+blik|platnosc)\b\s*/,
  /^(?:transakcja\s+karta\s+(?:platnicza|debetowa|kredytowa)|transakcja\s+karta|transakcja\s+blik|operacja\s+karta|rozliczenie\s+transakcji|obciazenie\s+rachunku)\b\s*/,
  /^(?:przelew\s+(?:zewnetrzny\s+wychodzacy|zewnetrzny\s+przychodzacy|zewnetrzny|wychodzacy|krajowy|na\s+rachunek|express\s+elixir|express|elixir|natychmiastowy|internetowy|standardowy|zwykly|blik|z\s+konta))\b\s*/,
  /^(?:polecenie\s+zaplaty|zlecenie\s+stale)\b\s*/,
  /^(?:blik\s+platnosc|blik\s+zakup|blik)\b\s*/,
  /^(?:card\s+payment|card\s+purchase|pos\s+purchase)\b\s*/,
  /^(?:nazwa\s+odbiorcy|nazwa\s+nadawcy|dane\s+kontrahenta|tytul\s+transakcji|tytul|opis\s+operacji|opis\s+transakcji|lokalizacja|adres|nr\s+karty|numer\s+karty|nr\s+transakcji)\b\s*/,
];

const DRYRUN_REFUND_RE =
  /\b(?:zwrot|zwroty|refund|refunds|reimbursement|chargeback|storno|anulowanie\s+(?:transakcji|zamowienia|platnosci)|korekta\s+(?:transakcji|rozliczenia|platnosci)|cofniecie\s+(?:transakcji|platnosci))\b/;

const DRYRUN_OWN_TRANSFER_RE =
  /\b(?:przelew\s+wlasny|przelewy\s+wlasne|przelew\s+wewnetrzny|przelewy\s+wewnetrzne|transakcja\s+wlasna|transfer\s+wlasny|own\s+transfer|internal\s+transfer|self\s+transfer|konto\s+wlasne|rachunek\s+wlasny|na\s+rachunek\s+wlasny|z\s+rachunku\s+wlasnego|na\s+konto\s+wlasne|z\s+konta\s+wlasnego|miedzy\s+wlasnymi|miedzy\s+kontami|miedzy\s+rachunkami|konto\s+oszczednosciowe|rachunek\s+oszczednosciowy|cel\s+oszczednosciowy|zalozenie\s+lokaty|otwarcie\s+lokaty|zamkniecie\s+lokaty|przelew\s+na\s+lokate|splata\s+karty\s+kredytowej|splata\s+zadluzenia\s+karty|top\s*up|doladowanie\s+(?:revolut|wise|zen|portfela))\b/;

const DRYRUN_TECHNICAL_OP_RE =
  /\b(?:operacja\s+techniczna|operacje\s+techniczne|zapis\s+techniczny|ksiegowanie\s+techniczne|transakcja\s+techniczna|blokada|zwolnienie\s+blokady|preautoryzacja|preauth|rezerwacja\s+srodkow|zablokowanie\s+srodkow|odblokowanie\s+srodkow|przewalutowanie|wymiana\s+walut|roznice\s+kursowe|roznic\s+kursowych|przeksiegowanie|kapitalizacja\s+odsetek|naliczenie\s+odsetek|saldo\s+poczatkowe|saldo\s+koncowe|wyrownanie\s+salda|operacja\s+odrzucona|transakcja\s+odrzucona|transakcja\s+anulowana|anulacja\s+transakcji|exchanged\s+to|currency\s+exchange|reverted|anulowana|odrzucona)\b/;

/**
 * Returns the whitespace-delimited token immediately preceding `matchIdx` in a
 * `normalizeFingerprintText`-normalized string, or `null` when at index 0.
 * Strictly O(token length) with zero regex backtracking.
 */
function previousSpaceToken(text: string, matchIdx: number): string | null {
  if (matchIdx <= 0) return null;
  let end = matchIdx;
  while (end > 0 && text.charCodeAt(end - 1) === 32) {
    end -= 1;
  }
  if (end === 0) return null;
  const start = text.lastIndexOf(" ", end - 1) + 1;
  return text.slice(start, end);
}

const BP_PREFIX_CONTEXT_RE =
  /\b(?:stacj|paliw|tankowan|fuel|petrol)[a-z]*(?:\s+\d+)?\s+bp\b/;
const BP_FOLLOW_CONTEXT_RE =
  /\b(?:stacj|paliw|tankowan|benzyn|diesel\b|lpg\b|pb9[58]\b|fuel\b|petrol\b|express\b|wild\s+bean|europa\s+se)/;

function matchBpFuelLinear(text: string): boolean {
  if (BP_PREFIX_CONTEXT_RE.test(text)) {
    return true;
  }
  // Single-pass O(n) scan for the earliest `bp` token NOT preceded by `pko`.
  // Any later `bp` has a strictly shorter suffix, so checking the earliest one once is exact.
  for (const m of text.matchAll(/\bbp\b/g)) {
    const idx = m.index ?? -1;
    if (idx < 0) continue;
    if (previousSpaceToken(text, idx) === "pko") continue;
    return BP_FOLLOW_CONTEXT_RE.test(text.slice(idx + 2));
  }
  return false;
}

const PLAY_DIRECT_RE = /\bp4\b|\bplay24\b/;

function matchPlayTelecomLinear(text: string): boolean {
  if (PLAY_DIRECT_RE.test(text)) {
    return true;
  }
  // Single-pass O(n) scan: matches any `\bplay\b` token NOT preceded by `google`.
  for (const m of text.matchAll(/\bplay\b/g)) {
    const idx = m.index ?? -1;
    if (idx < 0) continue;
    if (previousSpaceToken(text, idx) !== "google") {
      return true;
    }
  }
  return false;
}

const PLUS_DIRECT_RE = /\b(?:polkomtel|iplus|plus\s+pl)\b/;
const PLUS_PREFIX_CONTEXT_RE =
  /\b(?:abonament|telefon|faktur|rachun|doladow|operator|siec)[a-z]*\s+plus\b/;
const PLUS_TOKEN_RE = /\bplus\b/;
const PLUS_FOLLOW_CONTEXT_RE =
  /\b(?:gsm\b|abonament|telefon|faktur|rachun|doladow|internet\b|swiatlowod|taryf|na\s+karte\b|mix\b|telekom)/;

function matchPlusTelecomLinear(text: string): boolean {
  if (PLUS_DIRECT_RE.test(text) || PLUS_PREFIX_CONTEXT_RE.test(text)) {
    return true;
  }
  const m = PLUS_TOKEN_RE.exec(text);
  if (m && m.index !== undefined) {
    return PLUS_FOLLOW_CONTEXT_RE.test(text.slice(m.index + 4));
  }
  return false;
}

interface DryRunRuleEntry {
  readonly id: string;
  readonly priority: number;
  readonly categoryKey: Exclude<DryRunCategoryKey, "uncategorized">;
  readonly allOf?: readonly RegExp[];
  readonly match?: (text: string) => boolean;
}

/**
 * Browser-safe, strictly linear O(n) mirror of ALL 41 rules in the `pl-merchants`
 * v1.0.0 rule pack, sorted identically to server `compileRuleEntries` by
 * `(priority ASC, id.toLowerCase() ASC)` with zero backtracking `.*` regexes.
 */
const DRYRUN_PL_MERCHANT_RULES_UNSORTED: readonly DryRunRuleEntry[] = [
  // Priority 100: compound / disambiguation brands
  {
    id: "pl-pl-dining-uber-eats",
    priority: 100,
    categoryKey: "dining",
    allOf: [/\buber(?:\s+com)?\s*eats\b|\bubereats\b/],
  },
  {
    id: "pl-pl-dining-bolt-food",
    priority: 100,
    categoryKey: "dining",
    allOf: [/\bbolt(?:\s+eu)?\s*food\b|\bboltfood\b/],
  },
  {
    id: "pl-pl-shipping-orlen-paczka",
    priority: 100,
    categoryKey: "shipping",
    allOf: [/\borlen\s+paczka\b/],
  },
  {
    id: "pl-pl-subscriptions-youtube-premium",
    priority: 100,
    categoryKey: "subscriptions",
    allOf: [
      /\b(?:youtube\s+(?:com\s+)?premium|youtubepremium|yt\s+premium)\b/,
    ],
  },
  {
    id: "pl-pl-transport-pkp-intercity",
    priority: 100,
    categoryKey: "transport",
    allOf: [/\b(?:pkp\s+(?:intercity|ic)|intercity|e\s*ic\s+pkp)\b/],
  },
  {
    id: "pl-pl-fuel-circle-k",
    priority: 100,
    categoryKey: "fuel",
    allOf: [/\bcircle\s*k\b/],
  },
  {
    id: "pl-pl-health-doz",
    priority: 100,
    categoryKey: "health",
    allOf: [
      /\b(?:doz\s+(?:apteka|s\s+a|sp|polska|pl)|apteka\s+doz|dbam\s+o\s+zdrowie)\b/,
    ],
  },
  {
    id: "pl-pl-health-gemini",
    priority: 100,
    categoryKey: "health",
    allOf: [
      /\b(?:apteka\s+gemini|gemini\s+apteka|aptekagemini|gemini\s+(?:polska|sp))\b/,
    ],
  },
  {
    id: "pl-pl-health-ziko",
    priority: 100,
    categoryKey: "health",
    allOf: [
      /\b(?:ziko\s+(?:apteka|dermo|optica|zdrowie)|apteka\s+ziko|zikoapteka)\b/,
    ],
  },
  {
    id: "pl-pl-health-super-pharm",
    priority: 100,
    categoryKey: "health",
    allOf: [/\bsuper\s*pharm\b/],
  },
  {
    id: "pl-pl-health-dr-max",
    priority: 100,
    categoryKey: "health",
    allOf: [/\bdr\s*max\b/],
  },
  {
    id: "pl-pl-health-cefarm",
    priority: 100,
    categoryKey: "health",
    allOf: [/\bcefarm(?:\s*24|\s*36\s*6)?\b/],
  },
  {
    id: "pl-pl-health-melissa",
    priority: 100,
    categoryKey: "health",
    allOf: [/\b(?:apteka\s+melissa|aptekamelissa)\b/],
  },
  {
    id: "pl-pl-health-sloneczna",
    priority: 100,
    categoryKey: "health",
    allOf: [/\bapteka\s+sloneczna\b/],
  },
  // Priority 150: standard merchants with word boundaries & short-name context
  {
    id: "pl-pl-groceries-biedronka",
    priority: 150,
    categoryKey: "groceries",
    allOf: [/\bbiedronka\b/],
  },
  {
    id: "pl-pl-groceries-lidl",
    priority: 150,
    categoryKey: "groceries",
    allOf: [/\blidl\b/],
  },
  {
    id: "pl-pl-groceries-zabka",
    priority: 150,
    categoryKey: "groceries",
    allOf: [/\bzabka\b/],
  },
  {
    id: "pl-pl-groceries-dino",
    priority: 150,
    categoryKey: "groceries",
    allOf: [/\bdino\b/],
  },
  {
    id: "pl-pl-groceries-auchan",
    priority: 150,
    categoryKey: "groceries",
    allOf: [/\bauchan\b/],
  },
  {
    id: "pl-pl-groceries-aldi",
    priority: 150,
    categoryKey: "groceries",
    allOf: [/\baldi\b/],
  },
  {
    id: "pl-pl-groceries-kaufland",
    priority: 150,
    categoryKey: "groceries",
    allOf: [/\bkaufland\b/],
  },
  {
    id: "pl-pl-fuel-bp",
    priority: 150,
    categoryKey: "fuel",
    match: matchBpFuelLinear,
  },
  {
    id: "pl-pl-fuel-shell",
    priority: 150,
    categoryKey: "fuel",
    allOf: [/\bshell\b/],
  },
  {
    id: "pl-pl-personal-care-rossmann",
    priority: 150,
    categoryKey: "personal_care",
    allOf: [/\brossmann?\b/],
  },
  {
    id: "pl-pl-personal-care-hebe",
    priority: 150,
    categoryKey: "personal_care",
    allOf: [/\bhebe\b/],
  },
  {
    id: "pl-pl-subscriptions-netflix",
    priority: 150,
    categoryKey: "subscriptions",
    allOf: [/\bnetflix\b/],
  },
  {
    id: "pl-pl-subscriptions-spotify",
    priority: 150,
    categoryKey: "subscriptions",
    allOf: [/\bspotify\b/],
  },
  {
    id: "pl-pl-transport-jakdojade",
    priority: 150,
    categoryKey: "transport",
    allOf: [/\bjakdojade\b/],
  },
  {
    id: "pl-pl-dining-pyszne-pl",
    priority: 150,
    categoryKey: "dining",
    allOf: [/\bpyszne\s+pl\b|\bpysznepl\b|\btakeaway\s+com\b/],
  },
  {
    id: "pl-pl-dining-glovo",
    priority: 150,
    categoryKey: "dining",
    allOf: [/\bglovo(?:app)?\b/],
  },
  {
    id: "pl-pl-online-shopping-allegro",
    priority: 150,
    categoryKey: "online_shopping",
    allOf: [/\ballegro\b/],
  },
  {
    id: "pl-pl-online-shopping-amazon",
    priority: 150,
    categoryKey: "online_shopping",
    allOf: [/\b(?:amazon|amzn)\b/],
  },
  {
    id: "pl-pl-shipping-inpost",
    priority: 150,
    categoryKey: "shipping",
    allOf: [/\binpost\b|\bpaczkomat\w*\b/],
  },
  {
    id: "pl-pl-shipping-dpd",
    priority: 150,
    categoryKey: "shipping",
    allOf: [/\bdpd\b/],
  },
  {
    id: "pl-pl-telecom-orange",
    priority: 150,
    categoryKey: "telecom",
    allOf: [/\borange\b/],
  },
  {
    id: "pl-pl-telecom-play",
    priority: 150,
    categoryKey: "telecom",
    match: matchPlayTelecomLinear,
  },
  {
    id: "pl-pl-telecom-t-mobile",
    priority: 150,
    categoryKey: "telecom",
    allOf: [/\bt\s*mobile\b/],
  },
  {
    id: "pl-pl-telecom-plus",
    priority: 150,
    categoryKey: "telecom",
    match: matchPlusTelecomLinear,
  },
  // Priority 200: broader parent brands evaluated after compound rules
  {
    id: "pl-pl-fuel-orlen",
    priority: 200,
    categoryKey: "fuel",
    allOf: [/\borlen\b/],
  },
  {
    id: "pl-pl-transport-uber",
    priority: 200,
    categoryKey: "transport",
    allOf: [/\buber\b/],
  },
  {
    id: "pl-pl-transport-bolt",
    priority: 200,
    categoryKey: "transport",
    allOf: [/\bbolt\b/],
  },
];

const DRYRUN_PL_MERCHANT_RULES: readonly DryRunRuleEntry[] = Object.freeze(
  [...DRYRUN_PL_MERCHANT_RULES_UNSORTED].sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    const aId = a.id.toLowerCase();
    const bId = b.id.toLowerCase();
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  }),
);

function matchesDryRunRule(rule: DryRunRuleEntry, text: string): boolean {
  if (text.length === 0) return false;
  if (rule.match) {
    return rule.match(text);
  }
  if (rule.allOf && rule.allOf.length > 0) {
    return rule.allOf.every((rx) => rx.test(text));
  }
  return false;
}

function normalizeDryRunPackText(value: string): string {
  let current = normalizeFingerprintText(value);
  if (current.length === 0) return "";
  let changed = true;
  while (changed && current.length > 0) {
    changed = false;
    for (const prefixRe of DRYRUN_BANK_PREFIX_PATTERNS) {
      const next = current.replace(prefixRe, "").trimStart();
      if (next.length < current.length) {
        current = next;
        changed = true;
      }
    }
  }
  return current.trim();
}

export function matchDryRunMerchantRule(
  payee: string,
  title: string,
): DryRunMerchantMatch | null {
  const normPayee = normalizeDryRunPackText(payee);
  const normTitle = normalizeDryRunPackText(title);
  const normBoth =
    normPayee && normTitle
      ? `${normPayee} ${normTitle}`
      : normPayee || normTitle;
  if (normBoth.length === 0) return null;
  for (const rule of DRYRUN_PL_MERCHANT_RULES) {
    if (
      matchesDryRunRule(rule, normPayee) ||
      matchesDryRunRule(rule, normTitle) ||
      matchesDryRunRule(rule, normBoth)
    ) {
      return { id: rule.id, categoryKey: rule.categoryKey };
    }
  }
  return null;
}

/**
 * Computes a lossless minor-unit (`bigint`) annual summary and First Sankey
 * breakdown directly from dry-run preview rows WITHOUT writing anything to DB.
 */
export function buildDryRunImportSummary(
  rows: readonly DryRunPreviewRowInput[],
  options: {
    readonly currency?: string;
    readonly includeStarterPackCategories?: boolean;
    readonly resolutions?: Readonly<Record<string, "import" | "skip">>;
    readonly confirmedRestores?: Readonly<Record<string, boolean>>;
  } = {},
): DryRunImportSummary {
  const includeStarter = options.includeStarterPackCategories !== false;
  let resolvedCurrency: string | null =
    options.currency && options.currency.trim().length > 0
      ? options.currency.trim().toUpperCase()
      : null;

  let activeRowCount = 0;
  let fromDay: string | null = null;
  let toDay: string | null = null;

  let totalInflowsMinor = 0n;
  let totalOutflowsMinor = 0n;
  let inflowRowCount = 0;
  let eligibleExpenseCount = 0;
  let matchedMerchantCount = 0;
  let ownTransferCount = 0;
  let ownTransferVolumeMinor = 0n;
  let refundRowCount = 0;
  let technicalExcludedCount = 0;
  let excludedOtherCurrencyCount = 0;
  const otherCurrencySet = new Set<string>();

  const bucketTotals = new Map<
    DryRunCategoryKey,
    { count: number; amountMinor: bigint }
  >();

  for (const row of rows) {
    if (typeof row.amountMinor !== "string") continue;
    const trimmedAmount = row.amountMinor.trim();
    if (!VALID_MINOR_INT_RE.test(trimmedAmount)) continue;

    const key = String(row.rowIndex);
    const isIncluded =
      row.decision === "import" ||
      (row.decision === "conflict" &&
        (options.resolutions?.[key] === "import" ||
          options.confirmedRestores?.[key] === true));
    if (!isIncluded) continue;

    const rowCurrency =
      row.currency && row.currency.trim().length > 0
        ? row.currency.trim().toUpperCase()
        : null;

    if (resolvedCurrency === null) {
      resolvedCurrency = rowCurrency ?? "PLN";
    } else if (rowCurrency !== null && rowCurrency !== resolvedCurrency) {
      excludedOtherCurrencyCount += 1;
      otherCurrencySet.add(rowCurrency);
      continue;
    }

    activeRowCount += 1;
    if (row.bookedOn) {
      if (fromDay === null || row.bookedOn < fromDay) fromDay = row.bookedOn;
      if (toDay === null || row.bookedOn > toDay) toDay = row.bookedOn;
    }

    const amountMinor = BigInt(trimmedAmount);
    if (amountMinor === 0n) continue;

    const rawPayeeNorm = normalizeFingerprintText(row.payee);
    const rawTitleNorm = normalizeFingerprintText(row.title);
    const combinedRawNorm =
      rawPayeeNorm && rawTitleNorm
        ? `${rawPayeeNorm} ${rawTitleNorm}`
        : rawPayeeNorm || rawTitleNorm;

    if (
      combinedRawNorm.length > 0 &&
      DRYRUN_OWN_TRANSFER_RE.test(combinedRawNorm)
    ) {
      ownTransferCount += 1;
      ownTransferVolumeMinor += amountMinor < 0n ? -amountMinor : amountMinor;
      continue;
    }
    if (
      combinedRawNorm.length > 0 &&
      DRYRUN_TECHNICAL_OP_RE.test(combinedRawNorm)
    ) {
      technicalExcludedCount += 1;
      continue;
    }
    // Exclude both positive and negative refund/reversal adjustments symmetrically
    // from cashflow inflows/outflows and surface `refundRowCount` transparently.
    if (combinedRawNorm.length > 0 && DRYRUN_REFUND_RE.test(combinedRawNorm)) {
      refundRowCount += 1;
      continue;
    }

    if (amountMinor > 0n) {
      inflowRowCount += 1;
      totalInflowsMinor += amountMinor;
      continue;
    }

    // Negative eligible outflow
    const expenseAbs = -amountMinor;
    eligibleExpenseCount += 1;
    totalOutflowsMinor += expenseAbs;

    const matchedRule = includeStarter
      ? matchDryRunMerchantRule(row.payee, row.title)
      : null;
    const bucketKey: DryRunCategoryKey =
      matchedRule?.categoryKey ?? "uncategorized";
    if (matchedRule !== null) {
      matchedMerchantCount += 1;
    }
    const existing = bucketTotals.get(bucketKey);
    if (existing) {
      existing.count += 1;
      existing.amountMinor += expenseAbs;
    } else {
      bucketTotals.set(bucketKey, { count: 1, amountMinor: expenseAbs });
    }
  }

  const netCashflowMinor = totalInflowsMinor - totalOutflowsMinor;
  const savingsMinor = netCashflowMinor > 0n ? netCashflowMinor : 0n;
  const deficitMinor = netCashflowMinor < 0n ? -netCashflowMinor : 0n;
  const poolMinor = totalInflowsMinor + deficitMinor;
  const savingsShareBps =
    poolMinor > 0n ? Number((savingsMinor * 10_000n) / poolMinor) : 0;

  const categories: DryRunCategoryBucket[] = [...bucketTotals.entries()]
    .map(([categoryKey, data]) => ({
      categoryKey,
      rowCount: data.count,
      amountMinor: data.amountMinor,
      shareBps:
        poolMinor > 0n ? Number((data.amountMinor * 10_000n) / poolMinor) : 0,
    }))
    .sort((a, b) => {
      if (
        a.categoryKey === "uncategorized" &&
        b.categoryKey !== "uncategorized"
      ) {
        return 1;
      }
      if (
        b.categoryKey === "uncategorized" &&
        a.categoryKey !== "uncategorized"
      ) {
        return -1;
      }
      if (b.amountMinor !== a.amountMinor) {
        return b.amountMinor > a.amountMinor ? 1 : -1;
      }
      return a.categoryKey.localeCompare(b.categoryKey);
    });

  return {
    currency: resolvedCurrency ?? "PLN",
    activeRowCount,
    fromDay,
    toDay,
    totalInflowsMinor,
    totalOutflowsMinor,
    netCashflowMinor,
    savingsMinor,
    deficitMinor,
    poolMinor,
    savingsShareBps,
    inflowRowCount,
    eligibleExpenseCount,
    matchedMerchantCount,
    unmatchedMerchantCount: eligibleExpenseCount - matchedMerchantCount,
    ownTransferCount,
    ownTransferVolumeMinor,
    refundRowCount,
    technicalExcludedCount,
    excludedOtherCurrencyCount,
    otherCurrencies: [...otherCurrencySet].sort(),
    categories,
  };
}
