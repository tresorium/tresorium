import {
  assertPgBigInt,
  type Day,
  type Id,
  type LotMatchKind,
  normalizeCurrency,
  type PortfolioTaxWrapper,
  roundRatio,
  type TaxAccountInput,
  type TaxDividendInput,
  type TaxEstimator,
  type TaxExclusionEntry,
  type TaxForeignDividendEntry,
  type TaxMatchEntry,
  type TaxNonSecuritiesEntry,
  type TaxSourceReference,
  type TaxSummary,
  type TaxWarningCode,
  type TaxWarningEntry,
  type TaxYear,
  ValidationError,
} from "@tresorium/core";

export const PL_PIT38_REGULATIONS_VERSION = "PL-PIT-38-2025-MF-v1" as const;

export const PL_PIT38_SOURCES: readonly TaxSourceReference[] = Object.freeze([
  Object.freeze({
    title: "Ministerstwo Finansów — Stawki i limity PIT",
    url: "https://podatki.gov.pl/podatki-osobiste/pit/stawki-i-limity",
  }),
  Object.freeze({
    title: "Ministerstwo Finansów — Broszura informacyjna do PIT-38 za 2025 r.",
    url: "https://www.podatki.gov.pl/media/g5ebnm2e/broszura-do-pit-38-za-2025-r.pdf",
  }),
]);

const POLISH_PIT38_RATE_NUM = 19n;
const POLISH_PIT38_RATE_DEN = 100n;
const PREFERENTIAL_WRAPPERS: ReadonlySet<PortfolioTaxWrapper> = new Set([
  "ike",
  "ikze",
  "oipe",
  "ppe",
  "ppk",
]);

/**
 * Verified Double Taxation Treaty portfolio dividend withholding caps (in bps)
 * for common markets with Poland. Never guessed for unlisted jurisdictions.
 */
export const PL_DTT_DIVIDEND_CAP_BPS: Readonly<Record<string, number>> =
  Object.freeze({
    US: 1500,
    GB: 1000,
    DE: 1500,
    IE: 1500,
    NL: 1500,
    FR: 1500,
    CH: 1500,
    CA: 1500,
  });

export interface PlPit38WorkingPaperJson {
  readonly status: "DRAFT_WORKING_PAPER_NOT_FOR_FILING";
  readonly draftOnly: true;
  readonly filingSupported: false;
  readonly year: number;
  readonly ownerId: Id;
  readonly currency: "PLN";
  readonly complete: boolean;
  readonly regulationsVersion: string;
  readonly sources: readonly TaxSourceReference[];
  readonly sectionC: {
    readonly description: string;
    readonly proceedsMinor: string | null;
    readonly costsMinor: string | null;
    readonly costBasisMinor: string | null;
    readonly sellFeesMinor: string | null;
    readonly gainMinor: string | null;
    readonly taxableBaseMinor: string | null;
    readonly estimatedTaxMinor: string | null;
    readonly matches: ReadonlyArray<{
      readonly accountId: Id;
      readonly accountName: string | null;
      readonly sellTradeId: Id;
      readonly buyTradeId: Id;
      readonly lotId: Id;
      readonly instrumentSymbol: string;
      readonly instrumentIsin: string | null;
      readonly kind: LotMatchKind;
      readonly acquiredDay: Day;
      readonly sellDay: Day;
      readonly qtyAtoms: string;
      readonly qtyScale: number;
      readonly proceedsPlnMinor: string | null;
      readonly costBasisPlnMinor: string | null;
      readonly sellFeePlnMinor: string | null;
      readonly totalCostPlnMinor: string | null;
      readonly gainPlnMinor: string | null;
      readonly fxPending: boolean;
      readonly sellFxTableNumber: string | null;
      readonly sellFxEffectiveDay: Day | null;
      readonly buyFxTableNumber: string | null;
      readonly buyFxEffectiveDay: Day | null;
    }>;
  };
  readonly sectionG: {
    readonly description: string;
    readonly complete: boolean;
    readonly grossPlnMinor: string | null;
    readonly withheldPlnMinor: string | null;
    readonly domesticTaxPlnMinor: string | null;
    readonly creditedTaxPlnMinor: string | null;
    readonly taxDuePlnMinor: string | null;
    readonly items: ReadonlyArray<{
      readonly dividendId: Id;
      readonly accountId: Id;
      readonly instrumentSymbol: string | null;
      readonly country: string;
      readonly payDay: Day;
      readonly grossPlnMinor: string | null;
      readonly withheldPlnMinor: string | null;
      readonly domesticTaxPlnMinor: string | null;
      readonly treatyDocumented: boolean;
      readonly treatyCapBps: number | null;
      readonly treatyLimitPlnMinor: string | null;
      readonly creditedTaxPlnMinor: string | null;
      readonly taxDuePlnMinor: string | null;
      readonly fxPending: boolean;
    }>;
  };
  readonly totalEstimatedTaxMinor: string | null;
  readonly exclusions: ReadonlyArray<{
    readonly accountId: Id | null;
    readonly itemId: Id | null;
    readonly name: string | null;
    readonly reason: string;
    readonly taxWrapper: string | null;
    readonly assetClass: string | null;
    readonly isolatedProceedsPlnMinor: string | null;
    readonly isolatedGainPlnMinor: string | null;
    readonly isolatedDividendsCount: number;
    readonly isolatedForeignWithheldPlnMinor: string | null;
    readonly note: string;
  }>;
  readonly warnings: readonly TaxWarningEntry[];
  readonly missingFxItemIds: readonly Id[];
}

export interface PlPit38WorkingPaperExport {
  readonly workingPaper: PlPit38WorkingPaperJson;
  readonly csv: string;
}

function minBigInt(a: bigint, b: bigint, c: bigint): bigint {
  let m = a < b ? a : b;
  if (c < m) m = c;
  return m;
}

function parseIsoYear(day: Day): number {
  return Number.parseInt(day.slice(0, 4), 10);
}

function assertValidYear(year: number): number {
  if (!Number.isInteger(year) || year < 1999 || year > 2100) {
    throw new ValidationError(`Invalid tax year: ${String(year)}`, {
      code: "INVALID_YEAR",
    });
  }
  return year;
}

function addWarning(
  warnings: Map<TaxWarningCode, { message: string; itemIds: Set<Id> }>,
  code: TaxWarningCode,
  message: string,
  itemId?: Id | null,
): void {
  let entry = warnings.get(code);
  if (!entry) {
    entry = { message, itemIds: new Set<Id>() };
    warnings.set(code, entry);
  }
  if (itemId) {
    entry.itemIds.add(itemId);
  }
}

function summarizeIsolatedBookForYear(
  account: TaxAccountInput,
  year: number,
): {
  readonly proceedsPln: bigint | null;
  readonly gainPln: bigint | null;
  readonly dividendsCount: number;
  readonly foreignWithheldPln: bigint | null;
} {
  let proceeds = 0n;
  let gain = 0n;
  let fxMissing = false;
  if (account.book) {
    const lotById = new Map(account.book.lots.map((l) => [l.id, l]));
    for (const match of account.book.matches) {
      if (parseIsoYear(match.disposedTaxDay) !== year) continue;
      const lot = lotById.get(match.lotId);
      if (match.fxPending || lot?.fxPending) {
        fxMissing = true;
        continue;
      }
      proceeds = assertPgBigInt(proceeds + match.grossProceedsPln, "isolated.proceeds");
      gain = assertPgBigInt(gain + match.realizedGainPln, "isolated.gain");
    }
  }
  const yearDividends = (account.dividends ?? []).filter(
    (d) => parseIsoYear(d.payDay) === year,
  );
  let foreignWithheld = 0n;
  let foreignFxMissing = false;
  for (const div of yearDividends) {
    if (div.country.trim().toUpperCase() === "PL") continue;
    if (div.fxPending || div.withheldBaseMinor === null) {
      foreignFxMissing = true;
      continue;
    }
    foreignWithheld = assertPgBigInt(
      foreignWithheld + div.withheldBaseMinor,
      "isolated.foreignWithheldPln",
    );
  }
  return {
    proceedsPln: fxMissing ? null : proceeds,
    gainPln: fxMissing ? null : gain,
    dividendsCount: yearDividends.length,
    foreignWithheldPln: foreignFxMissing ? null : foreignWithheld,
  };
}

function resolveTreatyCapBps(
  div: TaxDividendInput,
  country: string,
): number | null {
  if (div.treatyCapBps !== undefined && div.treatyCapBps !== null) {
    if (
      !Number.isInteger(div.treatyCapBps) ||
      div.treatyCapBps < 0 ||
      div.treatyCapBps > 10000
    ) {
      throw new ValidationError(
        `Invalid treatyCapBps (${String(div.treatyCapBps)}) for dividend ${div.id}`,
        { code: "INVALID_TREATY_CAP" },
      );
    }
    return div.treatyCapBps;
  }
  return PL_DTT_DIVIDEND_CAP_BPS[country] ?? null;
}

function processNonSecuritiesEntry(
  entry: TaxNonSecuritiesEntry,
  ownerId: Id,
  exclusions: TaxExclusionEntry[],
  warnings: Map<TaxWarningCode, { message: string; itemIds: Set<Id> }>,
): void {
  const effectiveOwner =
    entry.visibility === "shared"
      ? entry.assignedTaxpayerId ?? null
      : (entry.assignedTaxpayerId ?? entry.ownerUserId);

  if (
    effectiveOwner !== ownerId &&
    !(entry.visibility === "shared" && entry.assignedTaxpayerId == null)
  ) {
    exclusions.push({
      accountId: entry.id,
      itemId: entry.id,
      name: entry.name ?? null,
      ownerUserId: entry.ownerUserId,
      visibility: entry.visibility,
      taxWrapper: null,
      assetClass: entry.kind,
      reason: "OTHER_TAXPAYER",
      isolatedProceedsPln: null,
      isolatedGainPln: null,
      isolatedDividendsCount: 0,
      note: "Position belongs to another taxpayer and never affects this PIT-38 working calculation.",
    });
    return;
  }

  const isWallet = entry.kind === "crypto_wallet";
  const reason = isWallet ? "CRYPTO_WALLET_EXCLUDED" : "PHYSICAL_METALS_EXCLUDED";
  exclusions.push({
    accountId: entry.id,
    itemId: entry.id,
    name: entry.name ?? null,
    ownerUserId: entry.ownerUserId,
    visibility: entry.visibility,
    taxWrapper: null,
    assetClass: entry.kind,
    reason,
    isolatedProceedsPln: null,
    isolatedGainPln: null,
    isolatedDividendsCount: 0,
    note: isWallet
      ? "Watch-only crypto RPC wallet balances never enter PIT-38 Section C securities FIFO."
      : "Physical precious metals never enter PIT-38 Section C securities FIFO.",
  });
  addWarning(
    warnings,
    reason,
    isWallet
      ? "Crypto RPC wallet balances are excluded from securities FIFO."
      : "Physical precious metal lots are excluded from securities FIFO.",
    entry.id,
  );
}

/**
 * Pure Polish PIT-38 working tax estimator (`TaxEstimator`).
 * Computes exact minor-unit (grosze) estimates strictly isolated per `year` and `ownerId`:
 * - Excludes other taxpayers' accounts (`OTHER_TAXPAYER`), unassigned shared positions (`UNASSIGNED_SHARED_POSITION`),
 *   preferential wrappers IKE/IKZE/OIPE/PPE/PPK (`PREFERENTIAL_WRAPPER`), and crypto RPC wallets / physical metals.
 * - Separates ordinary securities FIFO (19% art. 30b, loss -> 0n) from foreign dividends (19% art. 30a, no automatic
 *   foreign tax credit without documented treaty confirmation).
 * - Blocks finalized totals (`null`, `complete: false`, `MISSING_TAX_FX`) whenever any relevant FX fixing is pending.
 */
export function evaluatePlPit38(input: TaxYear): TaxSummary {
  const year = assertValidYear(input.year);
  if (typeof input.ownerId !== "string" || input.ownerId.trim().length === 0) {
    throw new ValidationError("TaxYear.ownerId is required", {
      code: "INVALID_OWNER_ID",
    });
  }
  const currency = normalizeCurrency(input.baseCurrency ?? "PLN");
  if (currency !== "PLN") {
    throw new ValidationError(
      `Polish PIT-38 requires base currency "PLN", received "${currency}"`,
      { code: "UNSUPPORTED_TAX_CURRENCY" },
    );
  }

  const documentedDividendSet = new Set(input.documentedDividendIds ?? []);
  const exclusions: TaxExclusionEntry[] = [];
  const warnings = new Map<
    TaxWarningCode,
    { message: string; itemIds: Set<Id> }
  >();
  addWarning(
    warnings,
    "DRAFT_NOT_FOR_FILING",
    "Informational draft working paper only (Art. 30b & Art. 30a PIT). Does not file a tax return.",
  );

  for (const nonSec of input.nonSecurities ?? []) {
    processNonSecuritiesEntry(nonSec, input.ownerId, exclusions, warnings);
  }

  const matches: TaxMatchEntry[] = [];
  const foreignItems: TaxForeignDividendEntry[] = [];
  const missingFxItemIds = new Set<Id>();

  let proceedsPln = 0n;
  let costsPln = 0n;
  let costBasisPln = 0n;
  let sellFeesPln = 0n;
  let hasSecuritiesMissingFx = false;
  let hasStaleLotRun = false;

  let foreignGrossPln = 0n;
  let foreignWithheldPln = 0n;
  let foreignDomesticTaxPln = 0n;
  let foreignCreditedTaxPln = 0n;
  let foreignTaxDuePln = 0n;
  let hasForeignMissingFx = false;

  for (const account of input.accounts) {
    // 1. Taxpayer & shared-position attribution isolation
    if (account.visibility === "shared") {
      if (account.assignedTaxpayerId == null) {
        const isolated = summarizeIsolatedBookForYear(account, year);
        exclusions.push({
          accountId: account.accountId,
          itemId: null,
          name: account.name ?? null,
          ownerUserId: account.ownerUserId,
          visibility: account.visibility,
          taxWrapper: account.taxWrapper,
          assetClass: account.assetClass ?? null,
          reason: "UNASSIGNED_SHARED_POSITION",
          isolatedProceedsPln: isolated.proceedsPln,
          isolatedGainPln: isolated.gainPln,
          isolatedDividendsCount: isolated.dividendsCount,
          isolatedForeignWithheldPln: isolated.foreignWithheldPln,
          note: "Shared account has no explicit taxpayer assignment and is excluded until attributed.",
        });
        addWarning(
          warnings,
          "UNASSIGNED_SHARED_POSITION",
          "Shared accounts or positions without explicit taxpayer attribution are excluded from PIT-38.",
          account.accountId,
        );
        continue;
      }
      if (account.assignedTaxpayerId !== input.ownerId) {
        exclusions.push({
          accountId: account.accountId,
          itemId: null,
          name: account.name ?? null,
          ownerUserId: account.ownerUserId,
          visibility: account.visibility,
          taxWrapper: account.taxWrapper,
          assetClass: account.assetClass ?? null,
          reason: "OTHER_TAXPAYER",
          isolatedProceedsPln: null,
          isolatedGainPln: null,
          isolatedDividendsCount: 0,
          note: "Shared account is attributed to another taxpayer and excluded.",
        });
        continue;
      }
    } else {
      const effectiveOwner =
        account.assignedTaxpayerId !== undefined
          ? account.assignedTaxpayerId
          : account.ownerUserId;
      if (effectiveOwner === null) {
        exclusions.push({
          accountId: account.accountId,
          itemId: null,
          name: account.name ?? null,
          ownerUserId: account.ownerUserId,
          visibility: account.visibility,
          taxWrapper: account.taxWrapper,
          assetClass: account.assetClass ?? null,
          reason: "UNASSIGNED_SHARED_POSITION",
          isolatedProceedsPln: null,
          isolatedGainPln: null,
          isolatedDividendsCount: 0,
          note: "Account lacks taxpayer attribution and is excluded.",
        });
        addWarning(
          warnings,
          "UNASSIGNED_SHARED_POSITION",
          "Account without taxpayer attribution is excluded from PIT-38.",
          account.accountId,
        );
        continue;
      }
      if (effectiveOwner !== input.ownerId) {
        exclusions.push({
          accountId: account.accountId,
          itemId: null,
          name: account.name ?? null,
          ownerUserId: account.ownerUserId,
          visibility: account.visibility,
          taxWrapper: account.taxWrapper,
          assetClass: account.assetClass ?? null,
          reason: "OTHER_TAXPAYER",
          isolatedProceedsPln: null,
          isolatedGainPln: null,
          isolatedDividendsCount: 0,
          note: "Account belongs to another taxpayer and is strictly excluded.",
        });
        continue;
      }
    }

    // 2. Non-securities isolation (crypto RPC wallets, physical metals, virtual currencies)
    if (account.isCryptoRpcWallet || account.assetClass === "crypto_wallet") {
      exclusions.push({
        accountId: account.accountId,
        itemId: null,
        name: account.name ?? null,
        ownerUserId: account.ownerUserId,
        visibility: account.visibility,
        taxWrapper: account.taxWrapper,
        assetClass: account.assetClass ?? "crypto_wallet",
        reason: "CRYPTO_WALLET_EXCLUDED",
        isolatedProceedsPln: null,
        isolatedGainPln: null,
        isolatedDividendsCount: 0,
        note: "Crypto RPC wallet balances never enter PIT-38 Section C securities FIFO.",
      });
      addWarning(
        warnings,
        "CRYPTO_WALLET_EXCLUDED",
        "Crypto RPC wallet balances are excluded from securities FIFO.",
        account.accountId,
      );
      continue;
    }

    if (
      account.isPhysicalMetal ||
      account.assetClass === "physical_metal" ||
      account.assetClass === "metal"
    ) {
      exclusions.push({
        accountId: account.accountId,
        itemId: null,
        name: account.name ?? null,
        ownerUserId: account.ownerUserId,
        visibility: account.visibility,
        taxWrapper: account.taxWrapper,
        assetClass: account.assetClass ?? "physical_metal",
        reason: "PHYSICAL_METALS_EXCLUDED",
        isolatedProceedsPln: null,
        isolatedGainPln: null,
        isolatedDividendsCount: 0,
        note: "Physical precious metals never enter PIT-38 Section C securities FIFO.",
      });
      addWarning(
        warnings,
        "PHYSICAL_METALS_EXCLUDED",
        "Physical precious metals are excluded from securities FIFO.",
        account.accountId,
      );
      continue;
    }

    if (account.assetClass === "crypto") {
      exclusions.push({
        accountId: account.accountId,
        itemId: null,
        name: account.name ?? null,
        ownerUserId: account.ownerUserId,
        visibility: account.visibility,
        taxWrapper: account.taxWrapper,
        assetClass: "crypto",
        reason: "SEPARATE_ASSET_REGIME",
        isolatedProceedsPln: null,
        isolatedGainPln: null,
        isolatedDividendsCount: 0,
        note: "Virtual currencies are separated from PIT-38 Section C securities FIFO (governed by Art. 30b ust. 1a cost-pool rules).",
      });
      addWarning(
        warnings,
        "CRYPTO_SEPARATE_REGIME",
        "Crypto portfolios are excluded from Section C securities FIFO.",
        account.accountId,
      );
      continue;
    }

    // 3. OKI regime & preferential tax wrapper isolation (Art. 32 OKI Act; IKE/IKZE/OIPE/PPE/PPK)
    if (account.taxWrapper === "oki") {
      const isolated = summarizeIsolatedBookForYear(account, year);
      exclusions.push({
        accountId: account.accountId,
        itemId: null,
        name: account.name ?? null,
        ownerUserId: account.ownerUserId,
        visibility: account.visibility,
        taxWrapper: account.taxWrapper,
        assetClass: account.assetClass ?? null,
        reason: "OKI_REGIME",
        isolatedProceedsPln: isolated.proceedsPln,
        isolatedGainPln: isolated.gainPln,
        isolatedDividendsCount: isolated.dividendsCount,
        isolatedForeignWithheldPln: isolated.foreignWithheldPln,
        note: "OKI account capital gains, losses, and dividends are excluded from ordinary Polish PIT-38 under Art. 32 of the OKI Act (Dz.U. 2026 poz. 1098). Foreign withholding taxes remain visible separately and do not enter PIT-38 tax credits.",
      });
      continue;
    }

    if (PREFERENTIAL_WRAPPERS.has(account.taxWrapper)) {
      const isolated = summarizeIsolatedBookForYear(account, year);
      exclusions.push({
        accountId: account.accountId,
        itemId: null,
        name: account.name ?? null,
        ownerUserId: account.ownerUserId,
        visibility: account.visibility,
        taxWrapper: account.taxWrapper,
        assetClass: account.assetClass ?? null,
        reason: "PREFERENTIAL_WRAPPER",
        isolatedProceedsPln: isolated.proceedsPln,
        isolatedGainPln: isolated.gainPln,
        isolatedDividendsCount: isolated.dividendsCount,
        isolatedForeignWithheldPln: isolated.foreignWithheldPln,
        note: `Preferential wrapper (${account.taxWrapper.toUpperCase()}) isolated outside ordinary PIT-38 without assumptions about withdrawals or returns.`,
      });
      continue;
    }

    if (account.taxWrapper !== "taxable") {
      exclusions.push({
        accountId: account.accountId,
        itemId: null,
        name: account.name ?? null,
        ownerUserId: account.ownerUserId,
        visibility: account.visibility,
        taxWrapper: account.taxWrapper,
        assetClass: account.assetClass ?? null,
        reason: "OTHER_WRAPPER",
        isolatedProceedsPln: null,
        isolatedGainPln: null,
        isolatedDividendsCount: 0,
        note: `Non-ordinary wrapper '${account.taxWrapper}' excluded from automatic PIT-38 aggregation.`,
      });
      addWarning(
        warnings,
        "UNCLASSIFIED_WRAPPER",
        "Portfolios with 'other' tax wrapper are excluded from automatic PIT-38 taxable base.",
        account.accountId,
      );
      continue;
    }

    // 4. Ordinary taxable account: securities FIFO matches in `year`
    if (account.staleLotRun) {
      hasStaleLotRun = true;
      addWarning(
        warnings,
        "STALE_LOT_RUN",
        "Portfolio trades changed after the latest FIFO lot run; recompute lots before relying on PIT-38 totals.",
        account.accountId,
      );
    }

    if (account.pendingFxTradeIds && account.pendingFxTradeIds.length > 0) {
      hasSecuritiesMissingFx = true;
      for (const pendingId of account.pendingFxTradeIds) {
        missingFxItemIds.add(pendingId);
      }
    }

    if (account.book) {
      const lotById = new Map(account.book.lots.map((l) => [l.id, l]));

      for (const feeRec of account.book.fees) {
        if (parseIsoYear(feeRec.taxDay) === year && feeRec.fxPending) {
          hasSecuritiesMissingFx = true;
          missingFxItemIds.add(feeRec.tradeId);
        }
      }

      for (const match of account.book.matches) {
        if (parseIsoYear(match.disposedTaxDay) !== year) {
          continue;
        }
        const meta = account.instrumentMeta?.[match.instrumentId];
        if (meta?.kind === "metal" || meta?.kind === "crypto") {
          const isMetal = meta.kind === "metal";
          const code = isMetal
            ? "PHYSICAL_METALS_EXCLUDED"
            : "CRYPTO_SEPARATE_REGIME";
          exclusions.push({
            accountId: account.accountId,
            itemId: match.sellTradeId,
            name: account.name ?? null,
            ownerUserId: account.ownerUserId,
            visibility: account.visibility,
            taxWrapper: account.taxWrapper,
            assetClass: meta.kind,
            reason: isMetal ? "PHYSICAL_METALS_EXCLUDED" : "SEPARATE_ASSET_REGIME",
            isolatedProceedsPln: match.grossProceedsPln,
            isolatedGainPln: match.realizedGainPln,
            isolatedDividendsCount: 0,
            note: isMetal
              ? "Physical metal position excluded from securities FIFO."
              : "Crypto instrument excluded from securities FIFO.",
          });
          addWarning(
            warnings,
            code,
            isMetal
              ? "Physical metal trades are excluded from securities FIFO."
              : "Crypto trades are excluded from securities FIFO.",
            match.sellTradeId,
          );
          continue;
        }

        const matchedLot = lotById.get(match.lotId);
        const isMatchFxPending =
          Boolean(match.fxPending) || Boolean(matchedLot?.fxPending);

        if (isMatchFxPending) {
          hasSecuritiesMissingFx = true;
          if (match.fxPending || !matchedLot?.fxPending) {
            missingFxItemIds.add(match.sellTradeId);
          }
          if (matchedLot?.fxPending) {
            missingFxItemIds.add(matchedLot.buyTradeId);
          }
        } else {
          const totalMatchCost = assertPgBigInt(
            match.costBasisPln + match.sellFeePln,
            "pit38.matchCostPln",
          );
          proceedsPln = assertPgBigInt(
            proceedsPln + match.grossProceedsPln,
            "pit38.proceedsPln",
          );
          costsPln = assertPgBigInt(costsPln + totalMatchCost, "pit38.costsPln");
          costBasisPln = assertPgBigInt(
            costBasisPln + match.costBasisPln,
            "pit38.costBasisPln",
          );
          sellFeesPln = assertPgBigInt(
            sellFeesPln + match.sellFeePln,
            "pit38.sellFeesPln",
          );
        }

        matches.push({
          accountId: account.accountId,
          accountName: account.name ?? null,
          sellTradeId: match.sellTradeId,
          buyTradeId: match.buyTradeId,
          lotId: match.lotId,
          instrumentId: match.instrumentId,
          instrumentSymbol: meta?.symbol ?? match.instrumentId,
          instrumentIsin: meta?.isin ?? null,
          kind: match.kind,
          matchedQty: match.matchedQty,
          fractionalQty: match.fractionalQty,
          acquiredDay: match.acquiredTaxDay,
          sellDay: match.disposedTaxDay,
          proceedsPln: isMatchFxPending ? null : match.grossProceedsPln,
          costBasisPln: isMatchFxPending ? null : match.costBasisPln,
          sellFeePln: isMatchFxPending ? null : match.sellFeePln,
          totalCostPln: isMatchFxPending
            ? null
            : match.costBasisPln + match.sellFeePln,
          gainPln: isMatchFxPending ? null : match.realizedGainPln,
          fxPending: isMatchFxPending,
          sellFxTableNumber: match.grossFxTableNumber,
          sellFxEffectiveDay: match.grossFxEffectiveDay,
          sellFxRate: match.grossFxRate,
          buyFxTableNumber: matchedLot?.grossFxTableNumber ?? null,
          buyFxEffectiveDay: matchedLot?.grossFxEffectiveDay ?? null,
          buyFxRate: matchedLot?.grossFxRate ?? null,
        });
      }
    }

    // 5. Ordinary taxable account: dividends in `year` (separated from securities FIFO)
    for (const div of account.dividends ?? []) {
      if (parseIsoYear(div.payDay) !== year) {
        continue;
      }
      const divCountry = div.country.trim().toUpperCase();
      if (divCountry === "PL") {
        exclusions.push({
          accountId: account.accountId,
          itemId: div.id,
          name: div.instrumentSymbol ?? account.name ?? null,
          ownerUserId: account.ownerUserId,
          visibility: account.visibility,
          taxWrapper: account.taxWrapper,
          assetClass: account.assetClass ?? null,
          reason: "DOMESTIC_TAX_WITHHELD_AT_SOURCE",
          isolatedProceedsPln: div.grossBaseMinor,
          isolatedGainPln: null,
          isolatedDividendsCount: 1,
          note: "Domestic Polish dividend tax (19%) is settled by the Polish payer and omitted from PIT-38 Section G.",
        });
        continue;
      }

      const treatyDocumented =
        div.treatyDocumented === true || documentedDividendSet.has(div.id);
      const treatyCapBps = resolveTreatyCapBps(div, divCountry);
      const isDivFxPending =
        Boolean(div.fxPending) ||
        div.grossBaseMinor === null ||
        div.withheldBaseMinor === null;

      if (isDivFxPending) {
        hasForeignMissingFx = true;
        missingFxItemIds.add(div.id);
        foreignItems.push({
          dividendId: div.id,
          accountId: account.accountId,
          accountName: account.name ?? null,
          instrumentId: div.instrumentId ?? null,
          instrumentSymbol: div.instrumentSymbol ?? null,
          country: divCountry,
          payDay: div.payDay,
          grossPln: null,
          withheldPln: null,
          domesticTaxPln: null,
          treatyDocumented,
          treatyCapBps,
          treatyLimitPln: null,
          creditedTaxPln: null,
          taxDuePln: null,
          fxPending: true,
        });
        continue;
      }

      const grossPln = assertPgBigInt(div.grossBaseMinor!, "div.grossPln");
      const withheldPln = assertPgBigInt(
        div.withheldBaseMinor!,
        "div.withheldPln",
      );
      if (grossPln < 0n || withheldPln < 0n) {
        throw new ValidationError(
          `Dividend ${div.id} grossBaseMinor and withheldBaseMinor must be non-negative`,
          { code: "INVALID_DIVIDEND_AMOUNT" },
        );
      }
      const domesticTaxPln =
        grossPln > 0n
          ? roundRatio(
              grossPln * POLISH_PIT38_RATE_NUM,
              POLISH_PIT38_RATE_DEN,
            )
          : 0n;

      let treatyLimitPln: bigint | null = null;
      let creditedTaxPln = 0n;
      if (treatyDocumented) {
        if (treatyCapBps !== null) {
          treatyLimitPln = roundRatio(grossPln * BigInt(treatyCapBps), 10000n);
          creditedTaxPln = minBigInt(withheldPln, domesticTaxPln, treatyLimitPln);
        } else {
          creditedTaxPln = 0n;
          addWarning(
            warnings,
            "UNKNOWN_TREATY_LIMIT",
            `Foreign dividend treaty cap for country '${divCountry}' is unknown; foreign tax credit set to 0 until treaty rate is verified.`,
            div.id,
          );
        }
      } else if (withheldPln > 0n) {
        addWarning(
          warnings,
          "UNDOCUMENTED_FOREIGN_TAX_CREDIT",
          "Foreign withholding tax credit is set to 0 without explicit confirmation of treaty entitlement documentation.",
          div.id,
        );
      }

      const taxDuePln = assertPgBigInt(
        domesticTaxPln - creditedTaxPln,
        "div.taxDuePln",
      );

      foreignGrossPln = assertPgBigInt(
        foreignGrossPln + grossPln,
        "foreign.grossPln",
      );
      foreignWithheldPln = assertPgBigInt(
        foreignWithheldPln + withheldPln,
        "foreign.withheldPln",
      );
      foreignDomesticTaxPln = assertPgBigInt(
        foreignDomesticTaxPln + domesticTaxPln,
        "foreign.domesticTaxPln",
      );
      foreignCreditedTaxPln = assertPgBigInt(
        foreignCreditedTaxPln + creditedTaxPln,
        "foreign.creditedTaxPln",
      );
      foreignTaxDuePln = assertPgBigInt(
        foreignTaxDuePln + taxDuePln,
        "foreign.taxDuePln",
      );

      foreignItems.push({
        dividendId: div.id,
        accountId: account.accountId,
        accountName: account.name ?? null,
        instrumentId: div.instrumentId ?? null,
        instrumentSymbol: div.instrumentSymbol ?? null,
        country: divCountry,
        payDay: div.payDay,
        grossPln,
        withheldPln,
        domesticTaxPln,
        treatyDocumented,
        treatyCapBps,
        treatyLimitPln,
        creditedTaxPln,
        taxDuePln,
        fxPending: false,
      });
    }
  }

  if (missingFxItemIds.size > 0) {
    for (const id of [...missingFxItemIds].sort()) {
      addWarning(
        warnings,
        "MISSING_TAX_FX",
        "One or more taxable events or matched acquisition lots lack a frozen NBP Table A D-1 tax FX rate; summary is incomplete.",
        id,
      );
    }
  }

  matches.sort(
    (a, b) =>
      a.sellDay.localeCompare(b.sellDay) ||
      a.sellTradeId.localeCompare(b.sellTradeId) ||
      a.lotId.localeCompare(b.lotId),
  );
  foreignItems.sort(
    (a, b) =>
      a.payDay.localeCompare(b.payDay) ||
      a.dividendId.localeCompare(b.dividendId),
  );

  const securitiesComplete = !hasSecuritiesMissingFx && !hasStaleLotRun;
  const foreignComplete = !hasForeignMissingFx;
  const complete = securitiesComplete && foreignComplete;

  const gain = securitiesComplete
    ? assertPgBigInt(proceedsPln - costsPln, "pit38.gain")
    : null;
  const taxableBase =
    gain !== null ? (gain > 0n ? gain : 0n) : null;
  const estimate =
    taxableBase !== null
      ? taxableBase > 0n
        ? roundRatio(taxableBase * POLISH_PIT38_RATE_NUM, POLISH_PIT38_RATE_DEN)
        : 0n
      : null;

  const totalEstimate =
    complete && estimate !== null
      ? assertPgBigInt(estimate + foreignTaxDuePln, "pit38.totalEstimate")
      : null;

  const warningList: TaxWarningEntry[] = [...warnings.entries()].map(
    ([code, info]) => ({
      code,
      message: info.message,
      itemIds: [...info.itemIds].sort(),
    }),
  );

  return {
    year,
    ownerId: input.ownerId,
    currency: "PLN",
    complete,
    draftOnly: true,
    filingSupported: false,
    regulationsVersion: PL_PIT38_REGULATIONS_VERSION,
    sources: PL_PIT38_SOURCES,
    proceeds: securitiesComplete ? proceedsPln : null,
    costs: securitiesComplete ? costsPln : null,
    costBasis: securitiesComplete ? costBasisPln : null,
    sellFees: securitiesComplete ? sellFeesPln : null,
    gain,
    taxableBase,
    estimate,
    totalEstimate,
    matches,
    foreign: {
      complete: foreignComplete,
      items: foreignItems,
      grossPln: foreignComplete ? foreignGrossPln : null,
      withheldPln: foreignComplete ? foreignWithheldPln : null,
      domesticTaxPln: foreignComplete ? foreignDomesticTaxPln : null,
      creditedTaxPln: foreignComplete ? foreignCreditedTaxPln : null,
      taxDuePln: foreignComplete ? foreignTaxDuePln : null,
    },
    exclusions,
    warnings: warningList,
    missingFxItemIds: [...missingFxItemIds].sort(),
  };
}

const PURE_SIGNED_INT_RE = /^-?(?:0|[1-9]\d*)$/;
const CSV_FORMULA_PREFIX_RE = /^[\u0000-\u0020\u00A0]*[=+\-@\t\r]/;

function neutralizeCsvValue(value: string, strictInt = false): string {
  if (strictInt && PURE_SIGNED_INT_RE.test(value)) {
    return value;
  }
  const safe = CSV_FORMULA_PREFIX_RE.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function csvRow(cells: readonly { value: string | null; strictInt?: boolean }[]): string {
  return cells
    .map((c) => neutralizeCsvValue(c.value ?? "", Boolean(c.strictInt)))
    .join(",");
}

/**
 * Formats a PIT-38 `TaxSummary` into a draft working paper (JSON + formula-neutralized CSV)
 * organized along the Ministry of Finance PIT-38 brochure sections (Section C & Section G),
 * explicitly marked as DRAFT / NOT FOR DIRECT FILING.
 */
export function formatPlPit38WorkingPaper(
  summary: TaxSummary,
): PlPit38WorkingPaperExport {
  const workingPaper: PlPit38WorkingPaperJson = {
    status: "DRAFT_WORKING_PAPER_NOT_FOR_FILING",
    draftOnly: true,
    filingSupported: false,
    year: summary.year,
    ownerId: summary.ownerId,
    currency: "PLN",
    complete: summary.complete,
    regulationsVersion: summary.regulationsVersion,
    sources: summary.sources,
    sectionC: {
      description:
        "PIT-38 Sekcja C — Odpłatne zbycie papierów wartościowych (Art. 30b ust. 1 PIT, 19%)",
      proceedsMinor: summary.proceeds !== null ? summary.proceeds.toString(10) : null,
      costsMinor: summary.costs !== null ? summary.costs.toString(10) : null,
      costBasisMinor:
        summary.costBasis !== null ? summary.costBasis.toString(10) : null,
      sellFeesMinor:
        summary.sellFees !== null ? summary.sellFees.toString(10) : null,
      gainMinor: summary.gain !== null ? summary.gain.toString(10) : null,
      taxableBaseMinor:
        summary.taxableBase !== null ? summary.taxableBase.toString(10) : null,
      estimatedTaxMinor:
        summary.estimate !== null ? summary.estimate.toString(10) : null,
      matches: summary.matches.map((m) => ({
        accountId: m.accountId,
        accountName: m.accountName,
        sellTradeId: m.sellTradeId,
        buyTradeId: m.buyTradeId,
        lotId: m.lotId,
        instrumentSymbol: m.instrumentSymbol,
        instrumentIsin: m.instrumentIsin,
        kind: m.kind,
        acquiredDay: m.acquiredDay,
        sellDay: m.sellDay,
        qtyAtoms: m.matchedQty.atoms.toString(10),
        qtyScale: m.matchedQty.scale,
        proceedsPlnMinor: m.proceedsPln !== null ? m.proceedsPln.toString(10) : null,
        costBasisPlnMinor: m.costBasisPln !== null ? m.costBasisPln.toString(10) : null,
        sellFeePlnMinor: m.sellFeePln !== null ? m.sellFeePln.toString(10) : null,
        totalCostPlnMinor: m.totalCostPln !== null ? m.totalCostPln.toString(10) : null,
        gainPlnMinor: m.gainPln !== null ? m.gainPln.toString(10) : null,
        fxPending: m.fxPending,
        sellFxTableNumber: m.sellFxTableNumber,
        sellFxEffectiveDay: m.sellFxEffectiveDay,
        buyFxTableNumber: m.buyFxTableNumber,
        buyFxEffectiveDay: m.buyFxEffectiveDay,
      })),
    },
    sectionG: {
      description:
        "PIT-38 Sekcja G — Dywidendy zagraniczne (Art. 30a ust. 1 pkt 4 i ust. 9-11 PIT, 19%)",
      complete: summary.foreign.complete,
      grossPlnMinor:
        summary.foreign.grossPln !== null
          ? summary.foreign.grossPln.toString(10)
          : null,
      withheldPlnMinor:
        summary.foreign.withheldPln !== null
          ? summary.foreign.withheldPln.toString(10)
          : null,
      domesticTaxPlnMinor:
        summary.foreign.domesticTaxPln !== null
          ? summary.foreign.domesticTaxPln.toString(10)
          : null,
      creditedTaxPlnMinor:
        summary.foreign.creditedTaxPln !== null
          ? summary.foreign.creditedTaxPln.toString(10)
          : null,
      taxDuePlnMinor:
        summary.foreign.taxDuePln !== null
          ? summary.foreign.taxDuePln.toString(10)
          : null,
      items: summary.foreign.items.map((d) => ({
        dividendId: d.dividendId,
        accountId: d.accountId,
        instrumentSymbol: d.instrumentSymbol,
        country: d.country,
        payDay: d.payDay,
        grossPlnMinor: d.grossPln !== null ? d.grossPln.toString(10) : null,
        withheldPlnMinor:
          d.withheldPln !== null ? d.withheldPln.toString(10) : null,
        domesticTaxPlnMinor:
          d.domesticTaxPln !== null ? d.domesticTaxPln.toString(10) : null,
        treatyDocumented: d.treatyDocumented,
        treatyCapBps: d.treatyCapBps,
        treatyLimitPlnMinor:
          d.treatyLimitPln !== null ? d.treatyLimitPln.toString(10) : null,
        creditedTaxPlnMinor:
          d.creditedTaxPln !== null ? d.creditedTaxPln.toString(10) : null,
        taxDuePlnMinor: d.taxDuePln !== null ? d.taxDuePln.toString(10) : null,
        fxPending: d.fxPending,
      })),
    },
    totalEstimatedTaxMinor:
      summary.totalEstimate !== null ? summary.totalEstimate.toString(10) : null,
    exclusions: summary.exclusions.map((e) => ({
      accountId: e.accountId,
      itemId: e.itemId,
      name: e.name,
      reason: e.reason,
      taxWrapper: e.taxWrapper,
      assetClass: e.assetClass,
      isolatedProceedsPlnMinor:
        e.isolatedProceedsPln !== null
          ? e.isolatedProceedsPln.toString(10)
          : null,
      isolatedGainPlnMinor:
        e.isolatedGainPln !== null ? e.isolatedGainPln.toString(10) : null,
      isolatedDividendsCount: e.isolatedDividendsCount,
      isolatedForeignWithheldPlnMinor:
        e.isolatedForeignWithheldPln !== undefined &&
        e.isolatedForeignWithheldPln !== null
          ? e.isolatedForeignWithheldPln.toString(10)
          : null,
      note: e.note,
    })),
    warnings: summary.warnings,
    missingFxItemIds: summary.missingFxItemIds,
  };

  const lines: string[] = [
    "status,section,record_type,item_id,account_id,account_name,instrument_or_country,day,gross_pln_minor,cost_or_withheld_pln_minor,gain_or_credited_pln_minor,tax_pln_minor,fx_or_treaty_status,note",
    csvRow([
      { value: "DRAFT_NOT_FOR_FILING" },
      { value: "SECTION_C" },
      { value: "SUMMARY" },
      { value: String(summary.year) },
      { value: summary.ownerId },
      { value: "PIT-38 Working Paper" },
      { value: "PLN" },
      { value: `${summary.year}-12-31` },
      { value: workingPaper.sectionC.proceedsMinor, strictInt: true },
      { value: workingPaper.sectionC.costsMinor, strictInt: true },
      { value: workingPaper.sectionC.gainMinor, strictInt: true },
      { value: workingPaper.sectionC.estimatedTaxMinor, strictInt: true },
      { value: summary.complete ? "COMPLETE" : "INCOMPLETE" },
      { value: summary.regulationsVersion },
    ]),
  ];

  for (const m of workingPaper.sectionC.matches) {
    lines.push(
      csvRow([
        { value: "DRAFT_NOT_FOR_FILING" },
        { value: "SECTION_C" },
        { value: "FIFO_MATCH" },
        { value: m.sellTradeId },
        { value: m.accountId },
        { value: m.accountName },
        { value: m.instrumentSymbol },
        { value: m.sellDay },
        { value: m.proceedsPlnMinor, strictInt: true },
        { value: m.totalCostPlnMinor, strictInt: true },
        { value: m.gainPlnMinor, strictInt: true },
        { value: null },
        { value: m.fxPending ? "PENDING_FX" : m.sellFxTableNumber ?? "PLN" },
        { value: `lot:${m.lotId}` },
      ]),
    );
  }

  lines.push(
    csvRow([
      { value: "DRAFT_NOT_FOR_FILING" },
      { value: "SECTION_G" },
      { value: "FOREIGN_DIVIDENDS_SUMMARY" },
      { value: String(summary.year) },
      { value: summary.ownerId },
      { value: "Art. 30a Foreign Dividends" },
      { value: "FOREIGN" },
      { value: `${summary.year}-12-31` },
      { value: workingPaper.sectionG.grossPlnMinor, strictInt: true },
      { value: workingPaper.sectionG.withheldPlnMinor, strictInt: true },
      { value: workingPaper.sectionG.creditedTaxPlnMinor, strictInt: true },
      { value: workingPaper.sectionG.taxDuePlnMinor, strictInt: true },
      { value: summary.foreign.complete ? "COMPLETE" : "INCOMPLETE" },
      { value: summary.regulationsVersion },
    ]),
  );

  for (const d of workingPaper.sectionG.items) {
    lines.push(
      csvRow([
        { value: "DRAFT_NOT_FOR_FILING" },
        { value: "SECTION_G" },
        { value: "FOREIGN_DIVIDEND" },
        { value: d.dividendId },
        { value: d.accountId },
        { value: d.instrumentSymbol },
        { value: d.country },
        { value: d.payDay },
        { value: d.grossPlnMinor, strictInt: true },
        { value: d.withheldPlnMinor, strictInt: true },
        { value: d.creditedTaxPlnMinor, strictInt: true },
        { value: d.taxDuePlnMinor, strictInt: true },
        {
          value: d.fxPending
            ? "PENDING_FX"
            : d.treatyDocumented
              ? "TREATY_DOCUMENTED"
              : "TREATY_UNDOCUMENTED",
        },
        { value: d.treatyCapBps !== null ? `cap_bps:${d.treatyCapBps}` : "cap_bps:unknown" },
      ]),
    );
  }

  for (const ex of workingPaper.exclusions) {
    lines.push(
      csvRow([
        { value: "DRAFT_NOT_FOR_FILING" },
        { value: "EXCLUSIONS" },
        { value: ex.reason },
        { value: ex.itemId },
        { value: ex.accountId },
        { value: ex.name },
        { value: ex.taxWrapper ?? ex.assetClass },
        { value: String(summary.year) },
        { value: ex.isolatedProceedsPlnMinor, strictInt: true },
        { value: ex.isolatedForeignWithheldPlnMinor, strictInt: true },
        { value: ex.isolatedGainPlnMinor, strictInt: true },
        { value: "0", strictInt: true },
        { value: "EXCLUDED" },
        { value: ex.note },
      ]),
    );
  }

  return {
    workingPaper,
    csv: `${lines.join("\n")}\n`,
  };
}

export const plPit38TaxEstimator: TaxEstimator = Object.freeze({
  id: "pl-pit38",
  version: PL_PIT38_REGULATIONS_VERSION,
  run: evaluatePlPit38,
});
