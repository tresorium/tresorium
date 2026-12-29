export interface PortfolioPnlSummaryInput {
  readonly realized: {
    readonly status: string;
    readonly gainPln: string | null;
  };
  readonly dividends: {
    readonly netPln: string | null;
  };
}

export interface PortfolioRealizedKpiState {
  /** Combined realized + dividends minor PLN string, ONLY when realized FIFO is computed. */
  readonly combinedGainPln: string | null;
  /** True when FIFO realized P&L has not been computed yet (do NOT display 0,00 zł). */
  readonly realizedNotComputed: boolean;
  /** Standalone net dividends minor PLN string if available (may still be shown as context). */
  readonly dividendsNetPln: string | null;
}

/**
 * Evaluates the combined Realized P&L + Dividends KPI without turning an
 * uncomputed FIFO realized result (`status: "not_computed"` / `gainPln: null`)
 * into a misleading `0,00 zł`.
 */
export function evaluatePortfolioRealizedKpi(
  pnl: PortfolioPnlSummaryInput | null | undefined,
): PortfolioRealizedKpiState {
  if (!pnl) {
    return {
      combinedGainPln: null,
      realizedNotComputed: false,
      dividendsNetPln: null,
    };
  }

  const dividendsNetPln = pnl.dividends.netPln ?? null;
  const realizedGainPln = pnl.realized.gainPln ?? null;

  if (pnl.realized.status === "not_computed" || realizedGainPln === null) {
    return {
      combinedGainPln: null,
      realizedNotComputed: true,
      dividendsNetPln,
    };
  }

  const combined = BigInt(realizedGainPln) + BigInt(dividendsNetPln ?? "0");
  return {
    combinedGainPln: combined.toString(10),
    realizedNotComputed: false,
    dividendsNetPln,
  };
}
