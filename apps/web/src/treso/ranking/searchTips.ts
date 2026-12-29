import type { WorkspaceKind } from "@tresorium/core";
import {
  INTERACTIVE_GUIDE_IDS,
  INTERACTIVE_GUIDES,
  type InteractiveGuideId,
  isGuideEligibleForContext,
} from "../guides/guideRegistry.js";
import type {
  InteractiveGuideLocaleCatalog,
  LocalizedGuideIndexMap,
} from "../guides/guideTypes.js";
import type { TresoHelpCatalog, TresoTip } from "../selectTips.js";

/**
 * Diacritic-insensitive Unicode normalizer (including Polish `ł -> l`).
 */
export function foldSearchText(input: string): string {
  return input
    .toLowerCase()
    .replace(/ł/g, "l")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Controlled bilingual (PL + EN) synonym & inflection expansion table for local 0-AI search.
 * Every token matching any alias in a group also scores against the group's canonical roots.
 */
const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["paragon", "paragonu", "paragony", "paragonow", "faktura", "faktury", "rachunek", "receipt", "receipts", "invoice", "capture", "gwarancja", "gwarancji", "warranty", "ocr"],
  ["wyciag", "wyciagu", "wyciagi", "wyciagow", "csv", "import", "importu", "duplikat", "duplikaty", "konflikt", "konflikty", "statement", "mapping", "mapowanie"],
  ["pit38", "pit-38", "pit", "belka", "belki", "podatek", "podatki", "fifo", "dywidenda", "dywidendy", "dywidend", "tax", "capital"],
  ["oki", "aktywow", "aktywa", "mianownik", "mianownika", "srednia", "srednie", "roczne", "podatek"],
  ["pensja", "pensji", "wynagrodzenie", "wynagrodzenia", "brutto", "salary", "payroll"],
  ["ppk", "ike", "ikze", "ppe", "oipe", "emerytura", "emerytalne", "retirement"],
  ["zloto", "zlota", "srebro", "metale", "metali", "uncja", "uncji", "gram", "gold", "silver", "metal", "metals", "nbp"],
  ["ksiegowa", "ksiegowej", "ksiegowosc", "paczka", "paczki", "jdg", "firma", "firmowe", "zus", "vat", "rezerwy", "rezerwa", "accountant", "business", "reserves"],
  ["dziecko", "dzieci", "sloik", "sloiki", "sloikow", "kieszonkowe", "kieszonkowego", "opiekun", "opiekunowie", "allowance", "allowances", "jar", "jars", "guardian"],
  ["odzyskaj", "odzyskanie", "odzyskiwanie", "backup", "kopia", "kopii", "eksport", "teczka", "awaryjna", "awaryjnej", "sejf", "age", "emergency", "recovery", "restore"],
  ["telefon", "telefonu", "macrodroid", "tasker", "skroty", "shortcuts", "apple", "inbox", "skrzynka", "skrzynki", "alias", "aliasy", "aliasow", "automatyzacja", "powiadomienia"],
  ["broker", "brokera", "brokerow", "ibkr", "trading212", "kraken", "coinbase", "binance", "bybit", "akcje", "etf", "portfel", "portfela", "inwestycje", "inwestycji", "portfolio", "investments", "holdings"],
  ["rodzina", "rodzinna", "rodzinne", "domownicy", "wspolne", "wspolny", "moje", "nasze", "calosc", "prywatnosc", "prywatnosci", "widocznosc", "household", "privacy", "shared", "private"],
  ["haslo", "hasla", "passkey", "passkeys", "klucz", "klucze", "2fa", "totp", "sesje", "sesja", "pat", "token", "tokeny", "bezpieczenstwo", "security"],
  ["wycena", "wyceny", "wycen", "cena", "ceny", "kurs", "kursy", "notowania", "byok", "coingecko", "twelvedata", "metalpriceapi", "enable", "valuations", "quotes", "connections"],
  ["konto", "konta", "saldo", "salda", "otwarcia", "korekta", "account", "accounts", "opening", "balance"],
  ["transakcja", "transakcje", "transakcji", "wydatek", "wydatki", "przychod", "przychody", "przelew", "przelewy", "kategoria", "kategorie", "regula", "reguly", "split", "transaction", "transactions", "expense", "income", "transfer"],
];

const SYNONYM_LOOKUP = (() => {
  const map = new Map<string, readonly string[]>();
  for (const group of SYNONYM_GROUPS) {
    for (const term of group) {
      const existing = map.get(term);
      if (existing) {
        map.set(term, [...new Set([...existing, ...group])]);
      } else {
        map.set(term, group);
      }
    }
  }
  return map;
})();

export function expandSearchToken(token: string): readonly string[] {
  const direct = SYNONYM_LOOKUP.get(token);
  if (direct) return direct;
  // Handle simple compound token like "pit 38" -> "pit38" or Polish prefix stem match (>=4 chars)
  if (token.length >= 4) {
    const out = new Set<string>([token]);
    for (const [key, group] of SYNONYM_LOOKUP) {
      if (key.startsWith(token) || token.startsWith(key)) {
        if (Math.min(key.length, token.length) >= 4) {
          for (const g of group) out.add(g);
        }
      }
    }
    return [...out];
  }
  return [token];
}

export interface SearchGuidesAndTipsOptions {
  readonly screenId?: string | null;
  readonly subTab?: string | null;
  readonly country?: string | null;
  readonly workspaceKind?: WorkspaceKind | null;
  readonly enabledModules?: ReadonlySet<string> | readonly string[];
  readonly isTouchDevice?: boolean;
  readonly privacyMasked?: boolean;
  readonly canWrite?: boolean;
}

export interface InteractiveGuideSearchHit {
  readonly guideId: InteractiveGuideId;
  readonly title: string;
  readonly summary: string;
  readonly estimatedMinutes: number;
  readonly score: number;
}

export interface UnifiedGuideSearchResult {
  readonly tips: readonly TresoTip[];
  readonly guides: readonly InteractiveGuideSearchHit[];
}

function scoreExpandedTokenAgainstFields(
  variants: readonly string[],
  titleFolded: string,
  keywordsFolded: string,
  bodyFolded: string,
): number {
  let best = 0;
  for (const v of variants) {
    if (!v) continue;
    if (titleFolded.includes(v)) {
      best = Math.max(best, v === variants[0] ? 6 : 4);
    }
    if (keywordsFolded.includes(v)) {
      best = Math.max(best, v === variants[0] ? 4 : 3);
    }
    if (bodyFolded.includes(v)) {
      best = Math.max(best, v === variants[0] ? 2 : 1);
    }
  }
  return best;
}

/**
 * Searches both catalog tips and interactive step-by-step guides (`G01`–`G17`)
 * deterministically with Polish/English diacritic folding, synonym & inflection
 * expansion, country gating, and current-screen relevance boost.
 *
 * Accepts either the lightweight `LocalizedGuideIndexMap` (loaded lazily from
 * `guides/index.json` without downloading all 17 guide bodies) or a full
 * `InteractiveGuideLocaleCatalog`.
 */
export function searchTipsAndGuides(
  query: string,
  catalog: TresoHelpCatalog,
  guideCatalog: InteractiveGuideLocaleCatalog | LocalizedGuideIndexMap | null,
  dismissedTipIds: ReadonlySet<string>,
  isTipEligible: (tip: TresoTip) => boolean,
  options?: SearchGuidesAndTipsOptions,
): UnifiedGuideSearchResult {
  const foldedQuery = foldSearchText(query);
  if (!foldedQuery) {
    return { tips: [], guides: [] };
  }

  // Collapse "pit 38" -> "pit38" while preserving individual tokens
  const normalizedQuery = foldedQuery.replace(/\bpit\s+38\b/g, "pit38");
  const tokens = normalizedQuery
    .split(/\s+/)
    .filter((tok) => tok.length > 0);
  if (tokens.length === 0) {
    return { tips: [], guides: [] };
  }

  const expandedTokens = tokens.map((tok) => expandSearchToken(tok));
  const activeScreenId = options?.screenId ?? null;

  const tipHits: Array<{ readonly tip: TresoTip; readonly score: number; readonly index: number }> = [];
  for (let index = 0; index < catalog.tips.length; index += 1) {
    const tip = catalog.tips[index]!;
    if (dismissedTipIds.has(tip.id)) continue;
    if (!isTipEligible(tip)) continue;

    const titleFolded = foldSearchText(tip.title);
    const bodyFolded = foldSearchText(tip.body);
    const kwFolded = foldSearchText((tip.keywords ?? []).join(" "));

    let totalScore = 0;
    let allMatched = true;
    for (const variants of expandedTokens) {
      const tokScore = scoreExpandedTokenAgainstFields(
        variants,
        titleFolded,
        kwFolded,
        bodyFolded,
      );
      if (tokScore === 0) {
        allMatched = false;
        break;
      }
      totalScore += tokScore;
    }
    if (!allMatched) continue;

    if (titleFolded.includes(normalizedQuery)) {
      totalScore += 5;
    }
    if (activeScreenId && tip.screenIds.includes(activeScreenId)) {
      totalScore += 3;
    }

    tipHits.push({ tip, score: totalScore, index });
  }

  tipHits.sort((a, b) => b.score - a.score || a.index - b.index);

  const guideHits: InteractiveGuideSearchHit[] = [];
  if (guideCatalog) {
    const isFullCatalog =
      "guides" in guideCatalog &&
      typeof guideCatalog.guides === "object" &&
      guideCatalog.guides !== null;
    for (const guideId of INTERACTIVE_GUIDE_IDS) {
      const spec = INTERACTIVE_GUIDES[guideId];
      if (
        !isGuideEligibleForContext(spec, {
          country: options?.country,
          workspaceKind: options?.workspaceKind,
          enabledModules: options?.enabledModules,
        })
      ) {
        continue;
      }
      const localized = isFullCatalog
        ? (guideCatalog as InteractiveGuideLocaleCatalog).guides[guideId]
        : (guideCatalog as LocalizedGuideIndexMap)[guideId];
      if (!localized) continue;

      const titleFolded = foldSearchText(localized.title);
      const extraBody =
        "steps" in localized && Array.isArray(localized.steps)
          ? ` ${localized.steps
              .map((s: { readonly title: string; readonly body: string }) => `${s.title} ${s.body}`)
              .join(" ")} ${"caveat" in localized && typeof localized.caveat === "string" ? localized.caveat : ""}`
          : "";
      const summaryFolded = foldSearchText(`${localized.summary}${extraBody}`);
      const kwFolded = foldSearchText(localized.keywords.join(" "));

      let totalScore = 0;
      let allMatched = true;
      for (const variants of expandedTokens) {
        const tokScore = scoreExpandedTokenAgainstFields(
          variants,
          titleFolded,
          kwFolded,
          summaryFolded,
        );
        if (tokScore === 0) {
          allMatched = false;
          break;
        }
        totalScore += tokScore;
      }
      if (!allMatched) continue;

      if (titleFolded.includes(normalizedQuery)) {
        totalScore += 5;
      }
      if (
        activeScreenId &&
        spec.screenIds.includes(activeScreenId as typeof spec.screenIds[number])
      ) {
        totalScore += 3;
      }

      guideHits.push({
        guideId,
        title: localized.title,
        summary: localized.summary,
        estimatedMinutes: spec.estimatedMinutes,
        score: totalScore,
      });
    }
    guideHits.sort((a, b) => b.score - a.score || a.guideId.localeCompare(b.guideId));
  }

  return {
    tips: tipHits.map((h) => h.tip),
    guides: guideHits,
  };
}
