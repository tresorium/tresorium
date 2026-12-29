export interface WealthDayBreakdownInput {
  readonly cashMinor: string;
  readonly brokerMinor: string;
  readonly walletMinor: string | null;
  readonly manualCryptoMinor: string;
  readonly metalsMinor: string;
  readonly propertyMinor: string;
  readonly bondsMinor: string;
  readonly receivablesMinor?: string | null;
  readonly liabilitiesMinor: string;
  readonly totalMinor: string;
}

export interface DashboardWealthBreakdown {
  readonly liquidMinor: bigint;
  readonly investedMinor: bigint;
  readonly illiquidMinor: bigint;
  readonly receivablesMinor: bigint;
  readonly liabilitiesMinor: bigint;
  readonly computedTotalMinor: bigint;
  readonly reportedTotalMinor: bigint;
  readonly discrepancyMinor: bigint;
}

export function computeDashboardWealthBreakdown(
  day: WealthDayBreakdownInput,
): DashboardWealthBreakdown {
  const liquidMinor = BigInt(day.cashMinor);
  const investedMinor =
    BigInt(day.brokerMinor) +
    BigInt(day.walletMinor ?? "0") +
    BigInt(day.manualCryptoMinor) +
    BigInt(day.metalsMinor) +
    BigInt(day.bondsMinor);
  const illiquidMinor = BigInt(day.propertyMinor);
  const receivablesMinor = BigInt(day.receivablesMinor ?? "0");
  const liabilitiesMinor = BigInt(day.liabilitiesMinor);
  const computedTotalMinor =
    liquidMinor +
    investedMinor +
    illiquidMinor +
    receivablesMinor -
    liabilitiesMinor;
  const reportedTotalMinor = BigInt(day.totalMinor);
  return {
    liquidMinor,
    investedMinor,
    illiquidMinor,
    receivablesMinor,
    liabilitiesMinor,
    computedTotalMinor,
    reportedTotalMinor,
    discrepancyMinor: reportedTotalMinor - computedTotalMinor,
  };
}

export interface WealthHubGapInput {
  readonly kind: string;
  readonly instrument?: string;
  readonly currency?: string;
  readonly reason?: string;
}

export interface WealthHubDayInput extends WealthDayBreakdownInput {
  readonly day: string;
  readonly isComplete?: boolean;
  readonly missing?: readonly WealthHubGapInput[];
}

export type WealthHubValuationMode =
  | "complete"
  | "partial"
  | "cash_only"
  | "error"
  | "empty";

export type WealthTileId =
  | "accounts"
  | "net_worth"
  | "investments"
  | "bonds"
  | "crypto"
  | "metals"
  | "property";

export type WealthTileValuationState = "valued" | "partial" | "unvalued";

export interface WealthHubStatusSummary {
  readonly mode: WealthHubValuationMode;
  readonly asOfDay: string | null;
  readonly missingCount: number;
  readonly tileStates: Readonly<Record<WealthTileId, WealthTileValuationState>>;
}

function classifyGapTiles(gap: WealthHubGapInput): readonly WealthTileId[] {
  const kind = (gap?.kind ?? "").toLowerCase();
  const instr = (gap?.instrument ?? "").toUpperCase();

  if (kind === "broker_quote" || instr.startsWith("BROKER:") || instr.startsWith("PORTFOLIO:")) {
    return ["investments"];
  }
  if (kind === "crypto_quote" || instr.startsWith("CRYPTO:") || instr.startsWith("WALLET:")) {
    return ["crypto"];
  }
  if (kind === "metal_quote" || instr.startsWith("METAL:")) {
    return ["metals"];
  }
  if (kind === "bond" || instr.startsWith("BOND:")) {
    return ["bonds"];
  }
  if (
    instr.startsWith("PROPERTY:") ||
    instr.startsWith("ASSET:") ||
    instr.startsWith("LOAN:")
  ) {
    return ["property"];
  }
  if (
    kind === "opening_balance" ||
    instr.startsWith("ACCOUNT:") ||
    instr.startsWith("CASH:")
  ) {
    return ["accounts"];
  }
  return [];
}

function parseMinorSafe(value: string | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

export function evaluateWealthHubStatus(params: {
  readonly latestDay: WealthHubDayInput | null;
  readonly sameCurrencyCashTotal: bigint | null;
  readonly foreignUnvaluedAccountsCount?: number;
  readonly investmentsModuleEnabled: boolean;
  readonly netWorthError: boolean;
}): WealthHubStatusSummary {
  const {
    latestDay,
    sameCurrencyCashTotal,
    foreignUnvaluedAccountsCount = 0,
    investmentsModuleEnabled,
    netWorthError,
  } = params;

  const missing = latestDay?.missing ?? [];
  const missingCount = missing.length;
  const gapCountByTile: Record<WealthTileId, number> = {
    accounts: 0,
    net_worth: missingCount,
    investments: 0,
    bonds: 0,
    crypto: 0,
    metals: 0,
    property: 0,
  };

  for (const gap of missing) {
    for (const tileId of classifyGapTiles(gap)) {
      gapCountByTile[tileId] += 1;
    }
  }

  let mode: WealthHubValuationMode;
  if (latestDay !== null) {
    const complete = (latestDay.isComplete ?? true) && missingCount === 0;
    mode = complete ? "complete" : "partial";
  } else if (investmentsModuleEnabled && netWorthError) {
    mode = "error";
  } else if (sameCurrencyCashTotal !== null) {
    mode = "cash_only";
  } else {
    mode = "empty";
  }

  const resolveTileState = (
    tileId: WealthTileId,
    minorStr: string | null | undefined,
  ): WealthTileValuationState => {
    if (!latestDay) {
      if (tileId === "accounts") {
        if (sameCurrencyCashTotal === null) {
          return foreignUnvaluedAccountsCount > 0 ? "unvalued" : "unvalued";
        }
        return foreignUnvaluedAccountsCount > 0 ? "partial" : "valued";
      }
      return "unvalued";
    }

    const parsed = parseMinorSafe(minorStr);
    if (parsed === null) return "unvalued";
    const tileGaps = gapCountByTile[tileId];
    if (tileGaps === 0) return "valued";
    return parsed === 0n ? "unvalued" : "partial";
  };

  const cryptoMinorStr = latestDay
    ? (
        BigInt(latestDay.manualCryptoMinor) +
        BigInt(latestDay.walletMinor ?? "0")
      ).toString(10)
    : null;

  const tileStates: Record<WealthTileId, WealthTileValuationState> = {
    accounts: resolveTileState("accounts", latestDay?.cashMinor),
    net_worth: resolveTileState("net_worth", latestDay?.totalMinor),
    investments: resolveTileState("investments", latestDay?.brokerMinor),
    bonds: resolveTileState("bonds", latestDay?.bondsMinor),
    crypto: resolveTileState("crypto", cryptoMinorStr),
    metals: resolveTileState("metals", latestDay?.metalsMinor),
    property: resolveTileState("property", latestDay?.propertyMinor),
  };

  return {
    mode,
    asOfDay: latestDay?.day ?? null,
    missingCount,
    tileStates,
  };
}
