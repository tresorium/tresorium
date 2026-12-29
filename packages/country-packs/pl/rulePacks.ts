import type { PackRule, RulePack } from "@tresorium/core";

export const PL_MERCHANTS_PACK_ID = "pl-merchants" as const;
export const PL_MERCHANTS_PACK_VERSION = "1.0.0" as const;

export const PL_MERCHANT_CATEGORY_KEYS = [
  "groceries",
  "fuel",
  "personal_care",
  "subscriptions",
  "transport",
  "dining",
  "online_shopping",
  "shipping",
  "telecom",
  "health",
] as const;

export type PlMerchantCategoryKey = (typeof PL_MERCHANT_CATEGORY_KEYS)[number];

export const PL_MERCHANTS_RULES: readonly PackRule[] = Object.freeze([
  // --- Priority 100: compound / disambiguation brands (must precede broader parent brands) ---
  Object.freeze({
    id: "pl-pl-dining-uber-eats",
    priority: 100,
    categoryKey: "dining",
    filters: Object.freeze({
      regex: "\\buber(?:\\s+com)?\\s*eats\\b|\\bubereats\\b",
      regexField: "both",
    }),
    description: "Uber Eats food delivery",
    examples: Object.freeze([
      "UBER *EATS HELP.UBER.COM",
      "PAYU*UBER_EATS WARSZAWA",
      "PŁATNOŚĆ KARTĄ UBER EATS",
    ]),
    reject: Object.freeze(["PayU S.A.", "Przelew własny Uber Eats"]),
  }),
  Object.freeze({
    id: "pl-pl-dining-bolt-food",
    priority: 100,
    categoryKey: "dining",
    filters: Object.freeze({
      regex: "\\bbolt(?:\\s+eu)?\\s*food\\b|\\bboltfood\\b",
      regexField: "both",
    }),
    description: "Bolt Food delivery",
    examples: Object.freeze([
      "BOLT FOOD WARSZAWA",
      "BOLT.EU/FOOD/2603",
      "BOLTFOOD KRAKÓW",
    ]),
    reject: Object.freeze(["Food Market", "Przelew własny Bolt Food"]),
  }),
  Object.freeze({
    id: "pl-pl-shipping-orlen-paczka",
    priority: 100,
    categoryKey: "shipping",
    filters: Object.freeze({
      regex: "\\borlen\\s+paczka\\b",
      regexField: "both",
    }),
    description: "Orlen Paczka parcel pickup and delivery",
    examples: Object.freeze([
      "ORLEN PACZKA WAW123",
      "PŁATNOŚĆ BLIK ORLEN PACZKA",
    ]),
    reject: Object.freeze(["Paczka pocztowa", "Zwrot Orlen Paczka"]),
  }),
  Object.freeze({
    id: "pl-pl-subscriptions-youtube-premium",
    priority: 100,
    categoryKey: "subscriptions",
    filters: Object.freeze({
      regex: "\\b(?:youtube\\s+(?:com\\s+)?premium|youtubepremium|yt\\s+premium)\\b",
      regexField: "both",
    }),
    description: "YouTube Premium streaming subscription",
    examples: Object.freeze([
      "GOOGLE *YOUTUBE PREMIUM",
      "YOUTUBE.COM/PREMIUM",
      "YT PREMIUM POLSKA",
    ]),
    reject: Object.freeze(["YouTube Ads", "YouTube SuperChat", "Google Pay"]),
  }),
  Object.freeze({
    id: "pl-pl-transport-pkp-intercity",
    priority: 100,
    categoryKey: "transport",
    filters: Object.freeze({
      regex: "\\b(?:pkp\\s+(?:intercity|ic)|intercity|e\\s*ic\\s+pkp)\\b",
      regexField: "both",
    }),
    description: "PKP Intercity rail tickets",
    examples: Object.freeze([
      "PKP INTERCITY S.A. WARSZAWA",
      "BILET PKP IC KRAKÓW",
      "E-IC PKP INTERCITY",
    ]),
    reject: Object.freeze(["PKP Energetyka S.A.", "PKP Cargo"]),
  }),
  Object.freeze({
    id: "pl-pl-fuel-circle-k",
    priority: 100,
    categoryKey: "fuel",
    filters: Object.freeze({
      regex: "\\bcircle\\s*k\\b",
      regexField: "both",
    }),
    description: "Circle K fuel stations",
    examples: Object.freeze([
      "CIRCLE K POLSKA",
      "STACJA CIRCLE-K 041",
      "CIRCLEK GDAŃSK",
    ]),
    reject: Object.freeze(["Circle Studio", "K Market"]),
  }),
  Object.freeze({
    id: "pl-pl-health-doz",
    priority: 100,
    categoryKey: "health",
    filters: Object.freeze({
      regex:
        "\\b(?:doz\\s+(?:apteka|s\\s+a|sp|polska|pl)|apteka\\s+doz|dbam\\s+o\\s+zdrowie)\\b",
      regexField: "both",
    }),
    description: "DOZ (Dbam o Zdrowie) pharmacy chain",
    examples: Object.freeze([
      "DOZ APTEKA WARSZAWA",
      "APTEKA DOZ DBAM O ZDROWIE",
      "DOZ.PL ZAKUPY",
    ]),
    reject: Object.freeze(["Dozorca Nieruchomości", "Apteka Niezależna"]),
  }),
  Object.freeze({
    id: "pl-pl-health-gemini",
    priority: 100,
    categoryKey: "health",
    filters: Object.freeze({
      regex:
        "\\b(?:apteka\\s+gemini|gemini\\s+apteka|aptekagemini|gemini\\s+(?:polska|sp))\\b",
      regexField: "both",
    }),
    description: "Apteka Gemini pharmacy chain",
    examples: Object.freeze([
      "APTEKA GEMINI GDAŃSK",
      "APTEKAGEMINI.PL",
      "GEMINI POLSKA SP. Z O.O.",
    ]),
    reject: Object.freeze(["Google Gemini Advanced", "Gemini Trust"]),
  }),
  Object.freeze({
    id: "pl-pl-health-ziko",
    priority: 100,
    categoryKey: "health",
    filters: Object.freeze({
      regex:
        "\\b(?:ziko\\s+(?:apteka|dermo|optica|zdrowie)|apteka\\s+ziko|zikoapteka)\\b",
      regexField: "both",
    }),
    description: "Ziko Apteka pharmacy chain",
    examples: Object.freeze([
      "ZIKO APTEKA KRAKÓW",
      "ZIKO DERMO WARSZAWA",
      "APTEKA ZIKO",
    ]),
    reject: Object.freeze(["Ziko Biuro", "Sklep Ziko"]),
  }),
  Object.freeze({
    id: "pl-pl-health-super-pharm",
    priority: 100,
    categoryKey: "health",
    filters: Object.freeze({
      regex: "\\bsuper\\s*pharm\\b",
      regexField: "both",
    }),
    description: "Super-Pharm pharmacy and drugstore chain",
    examples: Object.freeze([
      "SUPER-PHARM POLSKA",
      "APTEKA SUPER PHARM WARSZAWA",
    ]),
    reject: Object.freeze(["Super Market", "Pharma Consulting"]),
  }),
  Object.freeze({
    id: "pl-pl-health-dr-max",
    priority: 100,
    categoryKey: "health",
    filters: Object.freeze({
      regex: "\\bdr\\s*max\\b",
      regexField: "both",
    }),
    description: "Dr. Max pharmacy chain",
    examples: Object.freeze([
      "APTEKA DR.MAX WROCŁAW",
      "DR MAX POLSKA",
      "DRMAX ŁÓDŹ",
    ]),
    reject: Object.freeze(["Max Burger", "Dr Kowalski"]),
  }),
  Object.freeze({
    id: "pl-pl-health-cefarm",
    priority: 100,
    categoryKey: "health",
    filters: Object.freeze({
      regex: "\\bcefarm(?:\\s*24|\\s*36\\s*6)?\\b",
      regexField: "both",
    }),
    description: "Cefarm pharmacy chain",
    examples: Object.freeze([
      "CEFARM 36,6 WARSZAWA",
      "APTEKA CEFARM24",
    ]),
    reject: Object.freeze(["Farma Wiatrowa"]),
  }),
  Object.freeze({
    id: "pl-pl-health-melissa",
    priority: 100,
    categoryKey: "health",
    filters: Object.freeze({
      regex: "\\b(?:apteka\\s+melissa|aptekamelissa)\\b",
      regexField: "both",
    }),
    description: "Apteka Melissa pharmacy chain",
    examples: Object.freeze([
      "APTEKA MELISSA ŁÓDŹ",
      "APTEKAMELISSA.PL",
    ]),
    reject: Object.freeze(["Herbata Melisa", "Kwiaciarnia Melissa"]),
  }),
  Object.freeze({
    id: "pl-pl-health-sloneczna",
    priority: 100,
    categoryKey: "health",
    filters: Object.freeze({
      regex: "\\bapteka\\s+sloneczna\\b",
      regexField: "both",
    }),
    description: "Apteka Słoneczna pharmacy chain",
    examples: Object.freeze([
      "APTEKA SŁONECZNA KATOWICE",
      "PŁATNOŚĆ KARTĄ APTEKA SŁONECZNA",
    ]),
    reject: Object.freeze(["Wspólnota Mieszkaniowa Słoneczna", "Kawiarnia Słoneczna"]),
  }),

  // --- Priority 150: standard merchant rules with word boundaries & short-name context ---
  Object.freeze({
    id: "pl-pl-groceries-biedronka",
    priority: 150,
    categoryKey: "groceries",
    filters: Object.freeze({
      regex: "\\bbiedronka\\b",
      regexField: "both",
    }),
    description: "Biedronka supermarkets",
    examples: Object.freeze([
      "ZAKUP PRZY UŻYCIU KARTY BIEDRONKA WARSZAWA",
      "BIEDRONKA 1234 ŁÓDŹ",
    ]),
    reject: Object.freeze(["Blokada karty Biedronka", "Zwrot Biedronka"]),
  }),
  Object.freeze({
    id: "pl-pl-groceries-lidl",
    priority: 150,
    categoryKey: "groceries",
    filters: Object.freeze({
      regex: "\\blidl\\b",
      regexField: "both",
    }),
    description: "Lidl supermarkets",
    examples: Object.freeze([
      "LIDL SP. Z O.O. WARSZAWA",
      "PŁATNOŚĆ KARTĄ LIDL #402",
    ]),
    reject: Object.freeze(["Blokada karty Lidl", "Lidlania Test"]),
  }),
  Object.freeze({
    id: "pl-pl-groceries-zabka",
    priority: 150,
    categoryKey: "groceries",
    filters: Object.freeze({
      regex: "\\bzabka\\b",
      regexField: "both",
    }),
    description: "Żabka convenience stores",
    examples: Object.freeze([
      "SKLEP SPOŻYWCZY ŻABKA WARSZAWA",
      "PŁATNOŚĆ BLIK ŻABKA — ŁÓDŹ",
      "ZABKA NANO KRAKÓW",
    ]),
    reject: Object.freeze(["Zabawka Sklep", "Przelew własny Żabka"]),
  }),
  Object.freeze({
    id: "pl-pl-groceries-dino",
    priority: 150,
    categoryKey: "groceries",
    filters: Object.freeze({
      regex: "\\bdino\\b",
      regexField: "both",
    }),
    description: "Dino supermarkets",
    examples: Object.freeze([
      "DINO POLSKA S.A.",
      "MARKET DINO 812",
    ]),
    reject: Object.freeze(["Dinopark Zator", "Dinozaury Muzeum"]),
  }),
  Object.freeze({
    id: "pl-pl-groceries-auchan",
    priority: 150,
    categoryKey: "groceries",
    filters: Object.freeze({
      regex: "\\bauchan\\b",
      regexField: "both",
    }),
    description: "Auchan hypermarkets",
    examples: Object.freeze([
      "AUCHAN POLSKA PIASECZNO",
      "PŁATNOŚĆ KARTĄ AUCHAN",
    ]),
    reject: Object.freeze(["Auchanek Test"]),
  }),
  Object.freeze({
    id: "pl-pl-groceries-aldi",
    priority: 150,
    categoryKey: "groceries",
    filters: Object.freeze({
      regex: "\\baldi\\b",
      regexField: "both",
    }),
    description: "Aldi supermarkets",
    examples: Object.freeze([
      "ALDI SP. Z O.O. WROCŁAW",
      "TRANSAKCJA KARTĄ ALDI",
    ]),
    reject: Object.freeze(["Garibaldi Ristorante", "Aldin Consulting"]),
  }),
  Object.freeze({
    id: "pl-pl-groceries-kaufland",
    priority: 150,
    categoryKey: "groceries",
    filters: Object.freeze({
      regex: "\\bkaufland\\b",
      regexField: "both",
    }),
    description: "Kaufland hypermarkets",
    examples: Object.freeze([
      "KAUFLAND POLSKA KRAKÓW",
      "PŁATNOŚĆ KARTĄ KAUFLAND",
    ]),
    reject: Object.freeze(["Zwrot Kaufland"]),
  }),
  Object.freeze({
    id: "pl-pl-fuel-bp",
    priority: 150,
    categoryKey: "fuel",
    filters: Object.freeze({
      regex:
        "(?:^|.*\\s(?:[^p\\s]\\S*|p(?:k(?:o\\S+|[^o\\s]\\S*)?|[^k\\s]\\S*)?)\\s)bp\\b.*\\b(?:stacj|paliw|tankowan|benzyn|diesel\\b|lpg\\b|pb9[58]\\b|fuel\\b|petrol\\b|express\\b|wild\\s+bean|europa\\s+se)|\\b(?:stacj|paliw|tankowan|fuel|petrol)[a-z]*(?:\\s+\\d+)?\\s+bp\\b",
      regexField: "both",
    }),
    description: "BP fuel stations (requires fuel/station context, excludes PKO BP)",
    examples: Object.freeze([
      "BP STACJA PALIW 0312",
      "STACJA BP WARSZAWA",
      "BP EXPRESS PALIWO",
      "BP EUROPA SE",
    ]),
    reject: Object.freeze([
      "BP",
      "BP SP. Z O.O. PŁATNOŚĆ KARTĄ",
      "PKO BP S.A.",
      "PKO BP opłata za konto",
      "PKO BP przelew za paliwo",
    ]),
  }),
  Object.freeze({
    id: "pl-pl-fuel-shell",
    priority: 150,
    categoryKey: "fuel",
    filters: Object.freeze({
      regex: "\\bshell\\b",
      regexField: "both",
    }),
    description: "Shell fuel stations",
    examples: Object.freeze([
      "SHELL POLSKA V-POWER",
      "STACJA SHELL POZNAŃ",
    ]),
    reject: Object.freeze(["PowerShell Kurs", "Nutshell Books"]),
  }),
  Object.freeze({
    id: "pl-pl-personal-care-rossmann",
    priority: 150,
    categoryKey: "personal_care",
    filters: Object.freeze({
      regex: "\\brossmann?\\b",
      regexField: "both",
    }),
    description: "Rossmann drugstores",
    examples: Object.freeze([
      "ROSSMANN SDP ZAKUPY DROGERYJNE",
      "PŁATNOŚĆ BLIK ROSSMANN 123",
    ]),
    reject: Object.freeze(["Crossman Serwis", "Zwrot Rossmann"]),
  }),
  Object.freeze({
    id: "pl-pl-personal-care-hebe",
    priority: 150,
    categoryKey: "personal_care",
    filters: Object.freeze({
      regex: "\\bhebe\\b",
      regexField: "both",
    }),
    description: "Hebe drugstores",
    examples: Object.freeze([
      "DROGERIA HEBE WARSZAWA",
      "PŁATNOŚĆ KARTĄ HEBE 118",
    ]),
    reject: Object.freeze(["Thebes Tours", "Hebrews Cafe"]),
  }),
  Object.freeze({
    id: "pl-pl-subscriptions-netflix",
    priority: 150,
    categoryKey: "subscriptions",
    filters: Object.freeze({
      regex: "\\bnetflix\\b",
      regexField: "both",
    }),
    description: "Netflix streaming subscription",
    examples: Object.freeze([
      "NETFLIX.COM SUBSKRYPCJA",
      "PŁATNOŚĆ KARTĄ NETFLIX",
    ]),
    reject: Object.freeze(["Zwrot Netflix"]),
  }),
  Object.freeze({
    id: "pl-pl-subscriptions-spotify",
    priority: 150,
    categoryKey: "subscriptions",
    filters: Object.freeze({
      regex: "\\bspotify\\b",
      regexField: "both",
    }),
    description: "Spotify streaming subscription",
    examples: Object.freeze([
      "SPOTIFY AB STOCKHOLM",
      "SPOTIFY FAMILY PLN",
    ]),
    reject: Object.freeze(["Zwrot Spotify", "Spotify Refund"]),
  }),
  Object.freeze({
    id: "pl-pl-transport-jakdojade",
    priority: 150,
    categoryKey: "transport",
    filters: Object.freeze({
      regex: "\\bjakdojade\\b",
      regexField: "both",
    }),
    description: "Jakdojade public transit tickets",
    examples: Object.freeze([
      "CITY-NAV JAKDOJADE",
      "JAKDOJADE.PL BILET",
    ]),
    reject: Object.freeze(["Zwrot Jakdojade"]),
  }),
  Object.freeze({
    id: "pl-pl-dining-pyszne-pl",
    priority: 150,
    categoryKey: "dining",
    filters: Object.freeze({
      regex: "\\bpyszne\\s+pl\\b|\\bpysznepl\\b|\\btakeaway\\s+com\\b",
      regexField: "both",
    }),
    description: "Pyszne.pl food delivery",
    examples: Object.freeze([
      "PRZELEWY24*PYSZNE.PL",
      "PYSZNE.PL WARSZAWA",
      "PYSZNEPL ZAMÓWIENIE",
    ]),
    reject: Object.freeze(["Pyszne Pierogi Bar", "Pyszne Ciasto Cukiernia"]),
  }),
  Object.freeze({
    id: "pl-pl-dining-glovo",
    priority: 150,
    categoryKey: "dining",
    filters: Object.freeze({
      regex: "\\bglovo(?:app)?\\b",
      regexField: "both",
    }),
    description: "Glovo delivery",
    examples: Object.freeze([
      "GLOVOAPP WARSZAWA",
      "PAYU*GLOVO DOSTAWA",
    ]),
    reject: Object.freeze(["Glovex Transport"]),
  }),
  Object.freeze({
    id: "pl-pl-online-shopping-allegro",
    priority: 150,
    categoryKey: "online_shopping",
    filters: Object.freeze({
      regex: "\\ballegro\\b",
      regexField: "both",
    }),
    description: "Allegro online marketplace",
    examples: Object.freeze([
      "PAYU *ALLEGRO.PL",
      "ALLEGRO SMART WARSZAWA",
    ]),
    reject: Object.freeze([
      "PayU S.A.",
      "Przelewy24 PayPro S.A.",
      "Zwrot za zakupy Allegro",
    ]),
  }),
  Object.freeze({
    id: "pl-pl-online-shopping-amazon",
    priority: 150,
    categoryKey: "online_shopping",
    filters: Object.freeze({
      regex: "\\b(?:amazon|amzn)\\b",
      regexField: "both",
    }),
    description: "Amazon online retail",
    examples: Object.freeze([
      "AMAZON.PL",
      "AMZN MKTP DE",
      "AMAZON EU SARL",
    ]),
    reject: Object.freeze(["Amazonia ZOO"]),
  }),
  Object.freeze({
    id: "pl-pl-shipping-inpost",
    priority: 150,
    categoryKey: "shipping",
    filters: Object.freeze({
      regex: "\\binpost\\b|\\bpaczkomat\\w*\\b",
      regexField: "both",
    }),
    description: "InPost parcel lockers and courier",
    examples: Object.freeze([
      "INPOST SP. Z O.O.",
      "PACZKOMAT WAW123",
    ]),
    reject: Object.freeze(["Poczta Kwiatowa"]),
  }),
  Object.freeze({
    id: "pl-pl-shipping-dpd",
    priority: 150,
    categoryKey: "shipping",
    filters: Object.freeze({
      regex: "\\bdpd\\b",
      regexField: "both",
    }),
    description: "DPD courier services",
    examples: Object.freeze([
      "DPD POLSKA SP. Z O.O.",
      "DPD PICKUP KRAKÓW",
    ]),
    reject: Object.freeze(["DPDR Studio"]),
  }),
  Object.freeze({
    id: "pl-pl-telecom-orange",
    priority: 150,
    categoryKey: "telecom",
    filters: Object.freeze({
      regex: "\\borange\\b",
      regexField: "both",
    }),
    description: "Orange Polska telecom and internet",
    examples: Object.freeze([
      "ORANGE POLSKA ABONAMENT TELEFON",
      "PRZELEW WYCHODZĄCY ORANGE FLEX",
    ]),
    reject: Object.freeze(["Orangery Restaurant"]),
  }),
  Object.freeze({
    id: "pl-pl-telecom-play",
    priority: 150,
    categoryKey: "telecom",
    filters: Object.freeze({
      regex:
        "^(?:|.*\\s(?:[^g\\s]\\S*|g(?:o(?:o(?:g(?:l(?:e\\S+|[^e\\s]\\S*)?|[^l\\s]\\S*)?|[^g\\s]\\S*)?|[^o\\s]\\S*)?|[^o\\s]\\S*)?)\\s)play\\b|\\bp4\\b|\\bplay24\\b",
      regexField: "both",
    }),
    description: "Play (P4) telecom and internet (excludes Google Play)",
    examples: Object.freeze([
      "P4 SP. Z O.O. PLAY",
      "FAKTURA PLAY24",
      "PLAY ABONAMENT",
    ]),
    reject: Object.freeze([
      "GOOGLE *PLAY",
      "Google Play Store",
      "Sony PlayStation",
    ]),
  }),
  Object.freeze({
    id: "pl-pl-telecom-t-mobile",
    priority: 150,
    categoryKey: "telecom",
    filters: Object.freeze({
      regex: "\\bt\\s*mobile\\b",
      regexField: "both",
    }),
    description: "T-Mobile Polska telecom",
    examples: Object.freeze([
      "T-MOBILE POLSKA S.A.",
      "TMOBILE ABONAMENT",
    ]),
    reject: Object.freeze(["Mobile Cafe"]),
  }),
  Object.freeze({
    id: "pl-pl-telecom-plus",
    priority: 150,
    categoryKey: "telecom",
    filters: Object.freeze({
      regex:
        "\\b(?:polkomtel|iplus|plus\\s+pl)\\b|\\bplus\\b.*\\b(?:gsm\\b|abonament|telefon|faktur|rachun|doladow|internet\\b|swiatlowod|taryf|na\\s+karte\\b|mix\\b|telekom)|\\b(?:abonament|telefon|faktur|rachun|doladow|operator|siec)[a-z]*\\s+plus\\b",
      regexField: "both",
    }),
    description: "Plus (Polkomtel) telecom (requires telecom context)",
    examples: Object.freeze([
      "POLKOMTEL PLUS GSM",
      "PLUS ABONAMENT TELEFON",
      "DOŁADOWANIE PLUS",
      "PLUS.PL FAKTURA",
    ]),
    reject: Object.freeze([
      "Plus",
      "Disney Plus",
      "Canal Plus",
      "Konto Plus opłata za bankowość internetową",
      "Apteka Plus",
    ]),
  }),

  // --- Priority 200: broader parent brands evaluated after compound rules ---
  Object.freeze({
    id: "pl-pl-fuel-orlen",
    priority: 200,
    categoryKey: "fuel",
    filters: Object.freeze({
      regex: "\\borlen\\b",
      regexField: "both",
    }),
    description: "Orlen fuel stations",
    examples: Object.freeze([
      "PKN ORLEN STACJA 104",
      "ORLEN PAY PALIWO",
    ]),
    reject: Object.freeze(["Przelew własny Orlen"]),
  }),
  Object.freeze({
    id: "pl-pl-transport-uber",
    priority: 200,
    categoryKey: "transport",
    filters: Object.freeze({
      regex: "\\buber\\b",
      regexField: "both",
    }),
    description: "Uber ride-hailing (lower priority than Uber Eats)",
    examples: Object.freeze([
      "UBER *TRIP HELP.UBER.COM",
      "UBER BV AMSTERDAM",
    ]),
    reject: Object.freeze(["Hubert Kowalski", "Uberaba Sklep"]),
  }),
  Object.freeze({
    id: "pl-pl-transport-bolt",
    priority: 200,
    categoryKey: "transport",
    filters: Object.freeze({
      regex: "\\bbolt\\b",
      regexField: "both",
    }),
    description: "Bolt rides and scooters (lower priority than Bolt Food)",
    examples: Object.freeze([
      "BOLT.EU/O/260310",
      "BOLT PRZEJAZD WARSZAWA",
    ]),
    reject: Object.freeze(["Boltner Serwis", "Blokada karty Bolt"]),
  }),
]);

export const plMerchantsRulePack: RulePack = Object.freeze({
  id: PL_MERCHANTS_PACK_ID,
  version: PL_MERCHANTS_PACK_VERSION,
  rules: PL_MERCHANTS_RULES,
});

export const PL_RULE_PACKS: readonly RulePack[] = Object.freeze([
  plMerchantsRulePack,
]);
