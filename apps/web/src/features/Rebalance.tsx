import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  MoneyAmount,
  type UiLocaleId,
} from "@tresorium/ui";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { formatMinorString } from "./analyticsClient.js";

export interface RebalanceRealPosition {
  readonly id: string;
  readonly label: string;
  readonly valueMinor: string;
}

export interface RebalanceProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly realPortfolioName?: string | null;
  readonly realPositions?: readonly RebalanceRealPosition[];
}

interface EditableTarget {
  readonly id: string;
  readonly label: string;
  readonly currentMajor: string;
  readonly pct: string;
  readonly lotCostMajor: string;
  readonly feeMajor: string;
}

interface RebalanceApiResult {
  readonly objective: "squared" | "proportional";
  readonly currency: string;
  readonly cashMinor: string;
  readonly totalBeforeMinor: string;
  readonly totalAfterMinor: string;
  readonly noSalesOnly: true;
  readonly noSalesNotice: string;
  readonly allocation: {
    readonly buys: readonly string[];
    readonly feesMinor: string;
    readonly unusedMinor: string;
    readonly drift: readonly string[];
    readonly extraMinor: string | null;
    readonly extraUnconstrainedMinor: string | null;
    readonly extraExplanation: string | null;
    readonly approximate: boolean;
    readonly statesExplored: number;
  };
  readonly items: readonly {
    readonly id: string;
    readonly label: string;
    readonly targetBps: number;
    readonly currentMinor: string;
    readonly buyMinor: string;
    readonly feeMinor: string;
    readonly afterMinor: string;
    readonly driftMinor: string;
    readonly beforeBps: number;
    readonly afterBps: number;
  }[];
}

function parseStrictMajorToMinor(raw: string): string | null {
  const cleaned = raw.trim().replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) {
    return null;
  }
  const [wholePart = "0", fracPart = ""] = cleaned.split(".");
  return (BigInt(wholePart) * 100n + BigInt(fracPart.padEnd(2, "0"))).toString();
}

function parseStrictPctToBps(raw: string): number | null {
  const cleaned = raw.trim().replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const [wholePart = "0", fracPart = ""] = cleaned.split(".");
  const bps = Number(wholePart) * 100 + Number(fracPart.padEnd(2, "0"));
  return bps >= 0 && bps <= 10000 ? bps : null;
}

async function fetchCsrfToken(): Promise<string> {
  const csrfRes = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
  });
  if (!csrfRes.ok) {
    throw new Error("CSRF");
  }
  const data = (await csrfRes.json()) as { csrfToken?: string };
  if (!data.csrfToken) {
    throw new Error("CSRF");
  }
  return data.csrfToken;
}

export function Rebalance({
  locale,
  baseCurrency,
  realPortfolioName = null,
  realPositions = [],
}: RebalanceProps): React.ReactElement {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [dataSource, setDataSource] = React.useState<"none" | "real" | "sample">(
    "none",
  );
  const [cashMajor, setCashMajor] = React.useState("10000");
  const [objective, setObjective] = React.useState<"squared" | "proportional">(
    "squared",
  );
  const [targets, setTargets] = React.useState<readonly EditableTarget[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<RebalanceApiResult | null>(null);

  const handleLoadRealPositions = (): void => {
    if (realPositions.length === 0) return;
    const count = realPositions.length;
    const basePct = Math.floor(100 / count);
    const remainder = 100 - basePct * count;
    setTargets(
      realPositions.map((pos, idx) => {
        const minor = BigInt(pos.valueMinor);
        const whole = minor / 100n;
        const frac = (minor % 100n).toString().padStart(2, "0");
        return {
          id: pos.id,
          label: pos.label,
          currentMajor:
            frac === "00" ? whole.toString() : `${whole.toString()}.${frac}`,
          pct: String(basePct + (idx === 0 ? remainder : 0)),
          lotCostMajor: "0.01",
          feeMajor: "0",
        };
      }),
    );
    setDataSource("real");
    setResult(null);
    setError(null);
  };

  const handleLoadSampleModel = (): void => {
    setTargets([
      {
        id: "etf",
        label: t("portfolioPlanning.rebalance.sampleEtf"),
        currentMajor: "70000",
        pct: "60",
        lotCostMajor: "0.01",
        feeMajor: "0",
      },
      {
        id: "bonds",
        label: t("portfolioPlanning.rebalance.sampleBonds"),
        currentMajor: "20000",
        pct: "30",
        lotCostMajor: "0.01",
        feeMajor: "0",
      },
      {
        id: "gold",
        label: t("portfolioPlanning.rebalance.sampleGold"),
        currentMajor: "10000",
        pct: "10",
        lotCostMajor: "0.01",
        feeMajor: "0",
      },
    ]);
    setDataSource("sample");
    setResult(null);
    setError(null);
  };

  const handleCalculate = async (): Promise<void> => {
    setError(null);
    if (targets.length === 0) {
      setError(t("portfolioPlanning.rebalance.selectSourceFirst"));
      setResult(null);
      return;
    }
    const cashMinor = parseStrictMajorToMinor(cashMajor);
    if (cashMinor === null) {
      setError(t("portfolioPlanning.rebalance.error"));
      setResult(null);
      return;
    }

    const parsedTargets: Array<{
      id: string;
      label: string;
      currentMinor: string;
      bps: number;
      lotCostMinor: string;
      feeMinor: string;
      feeBps: number;
    }> = [];
    for (const item of targets) {
      const currentMinor = parseStrictMajorToMinor(item.currentMajor);
      const bps = parseStrictPctToBps(item.pct);
      const lotCostMinor = parseStrictMajorToMinor(item.lotCostMajor);
      const feeMinor = parseStrictMajorToMinor(item.feeMajor);
      if (
        currentMinor === null ||
        bps === null ||
        lotCostMinor === null ||
        BigInt(lotCostMinor) < 1n ||
        feeMinor === null
      ) {
        setError(t("portfolioPlanning.rebalance.error"));
        setResult(null);
        return;
      }
      parsedTargets.push({
        id: item.id,
        label: item.label,
        currentMinor,
        bps,
        lotCostMinor,
        feeMinor,
        feeBps: 0,
      });
    }

    setLoading(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const response = await fetch("/api/v1/portfolio-plans/rebalance", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({
          cashMinor,
          objective,
          currency: baseCurrency,
          targets: parsedTargets,
        }),
      });
      if (!response.ok) {
        setError(t("portfolioPlanning.rebalance.error"));
        setResult(null);
        return;
      }
      const data = (await response.json()) as RebalanceApiResult;
      setResult(data);
    } catch {
      setError(t("portfolioPlanning.rebalance.error"));
      setResult(null);
    } finally {
      setLoading(false);
    }
  };

  return (
    <Card data-testid="rebalance-panel">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>{t("portfolioPlanning.rebalance.title")}</CardTitle>
            <CardDescription>
              {t("portfolioPlanning.rebalance.subtitle")}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {dataSource === "sample" ? (
              <Badge variant="warn" data-testid="rebalance-sample-badge">
                {t("portfolioPlanning.rebalance.sampleBadge")}
              </Badge>
            ) : dataSource === "real" ? (
              <Badge variant="accent" data-testid="rebalance-real-badge">
                {t("portfolioPlanning.rebalance.realBadge")}
              </Badge>
            ) : null}
            <Badge variant="outline">
              {t("portfolioPlanning.rebalance.noSalesBadge")}
            </Badge>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-xs text-[var(--tr-fg-muted)]">
          {t("portfolioPlanning.rebalance.noSalesNotice")}
        </p>

        <div
          data-testid="rebalance-source-prompt"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-3.5 py-2.5 text-xs"
        >
          <span className="text-[var(--tr-fg-muted)]">
            {dataSource === "none"
              ? t("portfolioPlanning.rebalance.sourcePrompt")
              : dataSource === "sample"
                ? t("portfolioPlanning.rebalance.sampleWarning")
                : t("portfolioPlanning.rebalance.realLoadedNotice", {
                    portfolio: realPortfolioName ?? "",
                  })}
          </span>
          <div className="flex flex-wrap gap-2">
            {realPositions.length > 0 ? (
              <Button
                type="button"
                size="sm"
                variant="primary"
                data-testid="rebalance-load-real-btn"
                onClick={handleLoadRealPositions}
              >
                {t("portfolioPlanning.rebalance.loadRealPortfolio")}
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="rebalance-load-sample-btn"
              onClick={handleLoadSampleModel}
            >
              {t("portfolioPlanning.rebalance.loadSampleModel")}
            </Button>
          </div>
        </div>

        {targets.length > 0 ? (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="space-y-1 text-xs font-medium">
                <span>{t("portfolioPlanning.rebalance.cashLabel")}</span>
                <input
                  type="text"
                  data-testid="rebalance-cash-input"
                  value={cashMajor}
                  onChange={(e) => setCashMajor(e.target.value)}
                  className="tr-input w-full px-3 py-2 text-sm tabular-nums"
                />
              </label>
              <label className="space-y-1 text-xs font-medium">
                <span>{t("portfolioPlanning.rebalance.objectiveLabel")}</span>
                <select
                  data-testid="rebalance-objective-select"
                  value={objective}
                  onChange={(e) =>
                    setObjective(e.target.value as "squared" | "proportional")
                  }
                  className="tr-input w-full px-3 py-2 text-sm"
                >
                  <option value="squared">
                    {t("portfolioPlanning.rebalance.objectiveSquared")}
                  </option>
                  <option value="proportional">
                    {t("portfolioPlanning.rebalance.objectiveProportional")}
                  </option>
                </select>
              </label>
              <div className="flex items-end">
                <Button
                  type="button"
                  data-testid="rebalance-calculate-btn"
                  disabled={loading}
                  onClick={() => void handleCalculate()}
                  className="w-full"
                >
                  {loading
                    ? t("portfolioPlanning.rebalance.calculating")
                    : t("portfolioPlanning.rebalance.calculate")}
                </Button>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                    <th className="py-2 pr-2">
                      {t("portfolioPlanning.rebalance.colTarget")}
                    </th>
                    <th className="py-2 pr-2">
                      {t("portfolioPlanning.rebalance.colBefore")}
                    </th>
                    <th className="py-2 pr-2">
                      {t("portfolioPlanning.rebalance.colTargetPct")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {targets.map((row, idx) => (
                    <tr key={row.id} className="border-b border-[var(--tr-border)]">
                      <td className="py-1.5 pr-2 font-medium">{row.label}</td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="text"
                          aria-label={t("portfolioPlanning.rebalance.currentAria", {
                            label: row.label,
                          })}
                          value={row.currentMajor}
                          onChange={(e) => {
                            const val = e.target.value;
                            setTargets((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, currentMajor: val } : item,
                              ),
                            );
                          }}
                          className="tr-input min-h-[36px] w-28 px-2 py-1 text-xs tabular-nums"
                        />
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="text"
                          aria-label={t("portfolioPlanning.rebalance.targetPctAria", {
                            label: row.label,
                          })}
                          value={row.pct}
                          onChange={(e) => {
                            const val = e.target.value;
                            setTargets((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, pct: val } : item,
                              ),
                            );
                          }}
                          className="tr-input min-h-[36px] w-20 px-2 py-1 text-xs tabular-nums"
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}

        {error ? (
          <p className="text-xs text-[var(--tr-danger)]" role="alert">
            {error}
          </p>
        ) : null}

        {result ? (
          <div className="space-y-3" data-testid="rebalance-result">
            {result.allocation.approximate ? (
              <Badge variant="outline">
                {t("portfolioPlanning.rebalance.approximateBadge")}
              </Badge>
            ) : null}
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs tabular-nums">
                <thead>
                  <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                    <th className="py-2 pr-2">
                      {t("portfolioPlanning.rebalance.colTarget")}
                    </th>
                    <th className="py-2 pr-2">
                      {t("portfolioPlanning.rebalance.colBefore")}
                    </th>
                    <th className="py-2 pr-2">
                      {t("portfolioPlanning.rebalance.colBuy")}
                    </th>
                    <th className="py-2 pr-2">
                      {t("portfolioPlanning.rebalance.colFee")}
                    </th>
                    <th className="py-2 pr-2">
                      {t("portfolioPlanning.rebalance.colAfter")}
                    </th>
                    <th className="py-2 pr-2">
                      {t("portfolioPlanning.rebalance.colDrift")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {result.items.map((item) => (
                    <tr
                      key={item.id}
                      className="border-b border-[var(--tr-border)]"
                    >
                      <td className="py-1.5 pr-2 font-medium">{item.label}</td>
                      <td className="py-1.5 pr-2">
                        <MoneyAmount>
                          {formatMinorString(
                            item.currentMinor,
                            result.currency,
                            fmtLocale,
                          )}
                        </MoneyAmount>
                      </td>
                      <td className="py-1.5 pr-2 font-semibold">
                        <MoneyAmount>
                          {formatMinorString(
                            item.buyMinor,
                            result.currency,
                            fmtLocale,
                          )}
                        </MoneyAmount>
                      </td>
                      <td className="py-1.5 pr-2">
                        <MoneyAmount>
                          {formatMinorString(
                            item.feeMinor,
                            result.currency,
                            fmtLocale,
                          )}
                        </MoneyAmount>
                      </td>
                      <td className="py-1.5 pr-2">
                        <MoneyAmount>
                          {formatMinorString(
                            item.afterMinor,
                            result.currency,
                            fmtLocale,
                          )}
                        </MoneyAmount>
                      </td>
                      <td className="py-1.5 pr-2">
                        <MoneyAmount>
                          {formatMinorString(
                            item.driftMinor,
                            result.currency,
                            fmtLocale,
                          )}
                        </MoneyAmount>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
              <div>
                <span className="text-[var(--tr-fg-muted)]">
                  {t("portfolioPlanning.rebalance.feesLabel")}:{" "}
                </span>
                <strong className="tabular-nums">
                  {formatMinorString(
                    result.allocation.feesMinor,
                    result.currency,
                    fmtLocale,
                  )}
                </strong>
              </div>
              <div>
                <span className="text-[var(--tr-fg-muted)]">
                  {t("portfolioPlanning.rebalance.unusedLabel")}:{" "}
                </span>
                <strong className="tabular-nums">
                  {formatMinorString(
                    result.allocation.unusedMinor,
                    result.currency,
                    fmtLocale,
                  )}
                </strong>
              </div>
              <div>
                <span className="text-[var(--tr-fg-muted)]">
                  {t("portfolioPlanning.rebalance.extraLabel")}:{" "}
                </span>
                <strong className="tabular-nums">
                  {result.allocation.extraMinor !== null
                    ? formatMinorString(
                        result.allocation.extraMinor,
                        result.currency,
                        fmtLocale,
                      )
                    : t("portfolioPlanning.rebalance.extraImpossible")}
                </strong>
              </div>
            </div>
            {result.allocation.extraExplanation ? (
              <p className="text-xs text-[var(--tr-fg-muted)]">
                {result.allocation.extraExplanation}
              </p>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
