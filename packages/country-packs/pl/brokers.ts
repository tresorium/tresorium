import {
  type BrokerKindRule,
  type BrokerParser,
  createTabularBrokerParser,
  type DetailedBrokerParser,
  type InstrumentKind,
  normalizeBrokerHeaderCell,
  registerBrokerParser,
} from "@tresorium/core";

export const POLISH_BROKER_PARSER_IDS = [
  "pl-xtb",
  "pl-bossa",
  "pl-mbank-emakler",
] as const;

export type PolishBrokerParserId = (typeof POLISH_BROKER_PARSER_IDS)[number];

const PL_EXCHANGE_TO_MIC: Readonly<Record<string, string>> = {
  GPW: "XWAR",
  WSE: "XWAR",
  WARSAW: "XWAR",
  CATALYST: "XWAR",
  NEWCONNECT: "XNCO",
  NC: "XNCO",
  XWAR: "XWAR",
  XNCO: "XNCO",
  XETRA: "XETR",
  FRANKFURT: "XETR",
  XETR: "XETR",
  NASDAQ: "XNAS",
  XNAS: "XNAS",
  NYSE: "XNYS",
  XNYS: "XNYS",
  LSE: "XLON",
  LONDON: "XLON",
  XLON: "XLON",
  EURONEXT: "XPAR",
};

const PL_INSTRUMENT_KIND_RULES: Readonly<Record<string, InstrumentKind>> = {
  akcje: "equity",
  akcja: "equity",
  etf: "etf",
  obligacje: "bond",
  obligacja: "bond",
  fundusz: "fund",
  certyfikat: "fund",
  krypto: "crypto",
  metal: "metal",
  zloto: "metal",
  srebro: "metal",
};

const PL_COMMON_KIND_RULES: readonly BrokerKindRule[] = [
  {
    tokens: [
      "k",
      "kup",
      "kupno",
      "kupno akcji",
      "kupno etf",
      "nabycie",
      "stock purchase",
      "open buy",
      "buy",
    ],
    kind: "buy",
  },
  {
    tokens: [
      "s",
      "sprz",
      "sprzedaz",
      "sprzedaz akcji",
      "sprzedaz etf",
      "zbycie",
      "stock sale",
      "close sell",
      "sell",
    ],
    kind: "sell",
  },
  {
    tokens: ["dywidenda", "dyw", "dywidendy", "dividend", "div"],
    kind: "dividend",
  },
  {
    tokens: [
      "wplata",
      "zasilenie",
      "przelew przychodzacy",
      "deposit",
      "cash deposit",
    ],
    kind: "deposit",
  },
  {
    tokens: [
      "wyplata",
      "przelew wychodzacy",
      "withdrawal",
      "cash withdrawal",
    ],
    kind: "withdrawal",
  },
  {
    tokens: [
      "oplata",
      "prowizja",
      "oplata depozytowa",
      "custody fee",
      "commission",
      "fee",
    ],
    kind: "fee",
  },
  {
    tokens: ["split", "podzial", "scalenie"],
    kind: "split",
  },
];

function isSummaryOrCommentRow(row: readonly string[]): boolean {
  const first = (row[0] ?? "").trim();
  if (first.startsWith("#")) return true;
  const normFirst = normalizeBrokerHeaderCell(first);
  return (
    normFirst === "razem" ||
    normFirst === "suma" ||
    normFirst === "podsumowanie" ||
    normFirst === "total" ||
    normFirst === "saldo koncowe"
  );
}

/**
 * XTB S.A. Cash/Stock Operations statement parser (`pl-xtb`, `xtb-cash-operations-v1`).
 * `verifiedOnRealSample: false` until validated against a real anonymized user export.
 */
export const xtbBrokerParser: DetailedBrokerParser = createTabularBrokerParser({
  id: "pl-xtb",
  version: "1.0.0",
  brokerKey: "xtb",
  brokerName: "XTB",
  exportVersion: "xtb-cash-operations-v1",
  verifiedOnRealSample: false,
  confirmedHeaders: [
    "ID",
    "Typ",
    "Czas",
    "Data rozliczenia",
    "Symbol",
    "ISIN",
    "Rynek",
    "Wolumen",
    "Cena",
    "Kwota",
    "Prowizja",
    "Waluta",
    "Komentarz",
  ],
  requiredHeaderGroups: [
    ["typ", "type"],
    ["czas", "time"],
    ["kwota", "amount"],
    ["waluta", "currency"],
    ["komentarz", "comment"],
  ],
  headerAliases: {
    externalId: ["id", "nr operacji", "operation id", "position"],
    kind: ["typ", "type"],
    occurredAt: ["czas", "time"],
    taxDay: ["data rozliczenia", "settlement date", "value date"],
    symbol: ["symbol", "instrument"],
    isin: ["isin"],
    mic: ["rynek", "mic", "gielda", "exchange"],
    name: ["nazwa", "name"],
    instrumentKind: ["rodzaj", "rodzaj instrumentu", "instrument type"],
    quantity: ["wolumen", "volume", "ilosc", "liczba", "quantity"],
    unitPrice: ["cena", "price", "kurs"],
    gross: ["kwota", "amount", "wartosc"],
    fee: ["prowizja", "fee", "commission"],
    currency: ["waluta", "currency"],
    feeCurrency: ["waluta prowizji", "fee currency"],
    splitRatio: ["split", "proporcja", "split ratio"],
    comment: ["komentarz", "comment"],
  },
  dateFormat: "auto",
  decimalSeparator: "auto",
  allowNetCashGrossColumn: true,
  kindRules: PL_COMMON_KIND_RULES,
  exchangeToMic: PL_EXCHANGE_TO_MIC,
  instrumentKindRules: PL_INSTRUMENT_KIND_RULES,
  shouldSkipRow: (row) => isSummaryOrCommentRow(row),
});

/**
 * DM BOŚ / BOSSA trade & cash history parser (`pl-bossa`, `bossa-history-v1`).
 * `verifiedOnRealSample: false` until validated against a real anonymized user export.
 */
export const bossaBrokerParser: DetailedBrokerParser = createTabularBrokerParser({
  id: "pl-bossa",
  version: "1.0.0",
  brokerKey: "bossa",
  brokerName: "BOSSA (DM BOŚ)",
  exportVersion: "bossa-history-v1",
  verifiedOnRealSample: false,
  confirmedHeaders: [
    "Data zawarcia",
    "Godzina",
    "Data rozliczenia",
    "Nr zlecenia",
    "Papier",
    "ISIN",
    "Rynek",
    "Kierunek",
    "Liczba",
    "Kurs",
    "Wartość",
    "Prowizja",
    "Waluta",
  ],
  requiredHeaderGroups: [
    ["data zawarcia"],
    ["kierunek"],
    ["papier", "instrument"],
    ["liczba", "ilosc"],
    ["kurs", "cena"],
  ],
  headerAliases: {
    occurredDate: ["data zawarcia", "data transakcji"],
    occurredTime: ["godzina", "czas"],
    taxDay: ["data rozliczenia"],
    externalId: ["nr zlecenia", "nr transakcji", "id"],
    symbol: ["papier", "symbol", "instrument"],
    isin: ["isin"],
    mic: ["rynek", "mic", "gielda"],
    name: ["nazwa", "nazwa papieru"],
    instrumentKind: ["rodzaj", "typ instrumentu"],
    kind: ["kierunek", "rodzaj operacji"],
    quantity: ["liczba", "ilosc", "wolumen"],
    unitPrice: ["kurs", "cena"],
    gross: ["wartosc", "kwota"],
    fee: ["prowizja", "oplata"],
    currency: ["waluta"],
    feeCurrency: ["waluta prowizji"],
    splitRatio: ["split", "proporcja"],
    comment: ["komentarz", "opis", "uwagi"],
  },
  dateFormat: "auto",
  decimalSeparator: "auto",
  allowNetCashGrossColumn: false,
  kindRules: PL_COMMON_KIND_RULES,
  exchangeToMic: PL_EXCHANGE_TO_MIC,
  instrumentKindRules: PL_INSTRUMENT_KIND_RULES,
  shouldSkipRow: (row) => isSummaryOrCommentRow(row),
});

/**
 * mBank eMakler brokerage history parser (`pl-mbank-emakler`, `mbank-emakler-csv-v1`).
 * `verifiedOnRealSample: false` until validated against a real anonymized user export.
 */
export const mbankEmaklerBrokerParser: DetailedBrokerParser =
  createTabularBrokerParser({
    id: "pl-mbank-emakler",
    version: "1.0.0",
    brokerKey: "mbank_emakler",
    brokerName: "mBank eMakler",
    exportVersion: "mbank-emakler-csv-v1",
    verifiedOnRealSample: false,
    confirmedHeaders: [
      "Data transakcji",
      "Czas",
      "Data rozliczenia",
      "Papier",
      "ISIN",
      "Giełda",
      "Transakcja",
      "Liczba",
      "Cena",
      "Wartość",
      "Prowizja",
      "Waluta",
      "Nr transakcji",
    ],
    requiredHeaderGroups: [
      ["data transakcji"],
      ["transakcja"],
      ["papier", "nazwa papieru", "instrument"],
      ["gielda", "rynek"],
      ["wartosc", "wartosc transakcji"],
    ],
    headerAliases: {
      occurredDate: ["data transakcji"],
      occurredTime: ["czas", "godzina"],
      taxDay: ["data rozliczenia"],
      symbol: ["papier", "symbol", "nazwa papieru"],
      isin: ["isin"],
      mic: ["gielda", "rynek", "mic"],
      name: ["nazwa", "nazwa papieru"],
      instrumentKind: ["rodzaj", "typ instrumentu"],
      kind: ["transakcja", "kierunek", "rodzaj transakcji"],
      quantity: ["liczba", "ilosc"],
      unitPrice: ["cena", "kurs"],
      gross: ["wartosc", "wartosc transakcji", "kwota"],
      fee: ["prowizja", "oplata"],
      currency: ["waluta"],
      feeCurrency: ["waluta prowizji"],
      externalId: ["nr transakcji", "nr zlecenia", "id"],
      splitRatio: ["split", "proporcja"],
      comment: ["komentarz", "opis"],
    },
    dateFormat: "auto",
    decimalSeparator: "auto",
    allowNetCashGrossColumn: false,
    kindRules: PL_COMMON_KIND_RULES,
    exchangeToMic: PL_EXCHANGE_TO_MIC,
    instrumentKindRules: PL_INSTRUMENT_KIND_RULES,
    shouldSkipRow: (row) => isSummaryOrCommentRow(row),
  });

export const PL_BROKER_PARSERS: readonly DetailedBrokerParser[] = Object.freeze([
  xtbBrokerParser,
  bossaBrokerParser,
  mbankEmaklerBrokerParser,
]);

export function registerPlBrokerParsers(): void {
  registerBrokerParser(xtbBrokerParser, {
    aliases: ["xtb", "pl-xtb", "pl-xtb-v1"],
  });
  registerBrokerParser(bossaBrokerParser, {
    aliases: ["bossa", "pl-bossa", "pl-bossa-v1"],
  });
  registerBrokerParser(mbankEmaklerBrokerParser, {
    aliases: [
      "mbank_emakler",
      "mbank-emakler",
      "emakler",
      "pl-mbank-emakler",
      "pl-mbank-emakler-v1",
    ],
  });
}

// Auto-register PL broker parsers on import.
registerPlBrokerParsers();

export type { BrokerParser };
