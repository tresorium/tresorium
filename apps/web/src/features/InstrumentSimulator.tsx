import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  type UiLocaleId,
} from "@tresorium/ui";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { formatMinorString } from "./analyticsClient.js";

export interface InstrumentSimulatorProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
}

interface ScenarioTaxFlowDto {
  readonly day: string;
  readonly kind: string;
  readonly amountMinor: string;
}

interface ScenarioRowDto {
  readonly kind: string;
  readonly paidMinor: string;
  readonly netMinor: string;
  readonly realMinor: string;
  readonly savedInterestMinor: string;
  readonly taxes: readonly ScenarioTaxFlowDto[];
  readonly liquidOn: string | null;
  readonly breakEvenBps: string | null;
  readonly status: "complete" | "partial";
  readonly gaps: readonly string[];
}

interface CompareApiResult {
  readonly status: "complete" | "partial";
  readonly currency: string;
  readonly reference: string;
  readonly noAffiliateRanking: true;
  readonly scenarios: readonly ScenarioRowDto[];
}

function parseStrictMajorToMinor(raw: string): string | null {
  const cleaned = raw.trim().replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const [wholePart = "0", fracPart = ""] = cleaned.split(".");
  return (BigInt(wholePart) * 100n + BigInt(fracPart.padEnd(2, "0"))).toString();
}

function parseStrictInt(raw: string): number | null {
  const cleaned = raw.trim();
  if (!/^-?\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) ? n : null;
}

async function fetchCsrfToken(): Promise<string> {
  const csrfRes = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
  });
  if (!csrfRes.ok) throw new Error("CSRF");
  const data = (await csrfRes.json()) as { csrfToken?: string };
  if (!data.csrfToken) throw new Error("CSRF");
  return data.csrfToken;
}

export function InstrumentSimulator({
  locale,
  baseCurrency,
}: InstrumentSimulatorProps): React.ReactElement {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [initialMajor, setInitialMajor] = React.useState("10000");
  const [monthlyMajor, setMonthlyMajor] = React.useState("1000");
  const [monthsCount, setMonthsCount] = React.useState("12");
  const [rateBps, setRateBps] = React.useState("600");
  const [inflationBps, setInflationBps] = React.useState("250");
  const [okiMode, setOkiMode] = React.useState<"unknown" | "yes" | "no">(
    "unknown",
  );
  const [sortBy, setSortBy] = React.useState<"kind" | "net" | "real">("kind");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<CompareApiResult | null>(null);

  const handleCompare = async (): Promise<void> => {
    setError(null);
    const initialMinor = parseStrictMajorToMinor(initialMajor);
    const monthlyMinor = parseStrictMajorToMinor(monthlyMajor);
    const n = parseStrictInt(monthsCount);
    const rBps = parseStrictInt(rateBps);
    const iBps = parseStrictInt(inflationBps);
    if (
      initialMinor === null ||
      monthlyMinor === null ||
      n === null ||
      n < 1 ||
      n > 600 ||
      rBps === null ||
      iBps === null
    ) {
      setError(t("portfolioPlanning.simulator.error"));
      setResult(null);
      return;
    }

    setLoading(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const response = await fetch("/api/v1/portfolio-plans/compare", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({
          startDay: "2027-01-01",
          currency: baseCurrency,
          path: {
            initialMinor,
            monthlyMinor: Array.from({ length: n }, () => monthlyMinor),
            release: "cash",
            coupons: true,
            benefits: false,
          },
          rate: { n: String(rBps), d: "10000" },
          inflation: { n: String(iBps), d: "10000" },
          feeBps: 20,
          reference: "EDO",
          okiQualified:
            okiMode === "yes" ? true : okiMode === "no" ? false : null,
        }),
      });
      if (!response.ok) {
        setError(t("portfolioPlanning.simulator.error"));
        setResult(null);
        return;
      }
      setResult((await response.json()) as CompareApiResult);
    } catch {
      setError(t("portfolioPlanning.simulator.error"));
      setResult(null);
    } finally {
      setLoading(false);
    }
  };

  const sortedScenarios = React.useMemo(() => {
    if (!result) return [];
    const copy = [...result.scenarios];
    if (sortBy === "net") {
      copy.sort((a, b) => {
        const diff = BigInt(b.netMinor) - BigInt(a.netMinor);
        return diff > 0n ? 1 : diff < 0n ? -1 : 0;
      });
    } else if (sortBy === "real") {
      copy.sort((a, b) => {
        const diff = BigInt(b.realMinor) - BigInt(a.realMinor);
        return diff > 0n ? 1 : diff < 0n ? -1 : 0;
      });
    }
    return copy;
  }, [result, sortBy]);

  return (
    <Card data-testid="instrument-simulator-panel">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>{t("portfolioPlanning.simulator.title")}</CardTitle>
            <CardDescription>
              {t("portfolioPlanning.simulator.subtitle")}
            </CardDescription>
          </div>
          <Badge variant="outline">
            {t("portfolioPlanning.simulator.noAffiliateBadge")}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-6">
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.simulator.initialLabel")}</span>
            <input
              type="text"
              data-testid="simulator-initial-input"
              value={initialMajor}
              onChange={(e) => setInitialMajor(e.target.value)}
              className="min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.simulator.monthlyLabel")}</span>
            <input
              type="text"
              value={monthlyMajor}
              onChange={(e) => setMonthlyMajor(e.target.value)}
              className="min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.simulator.monthsLabel")}</span>
            <input
              type="text"
              value={monthsCount}
              onChange={(e) => setMonthsCount(e.target.value)}
              className="min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.simulator.rateBpsLabel")}</span>
            <input
              type="text"
              value={rateBps}
              onChange={(e) => setRateBps(e.target.value)}
              className="min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.simulator.inflationBpsLabel")}</span>
            <input
              type="text"
              value={inflationBps}
              onChange={(e) => setInflationBps(e.target.value)}
              className="min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.simulator.okiLabel")}</span>
            <select
              value={okiMode}
              onChange={(e) =>
                setOkiMode(e.target.value as "unknown" | "yes" | "no")
              }
              className="min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-2 text-xs"
            >
              <option value="unknown">
                {t("portfolioPlanning.simulator.okiUnknown")}
              </option>
              <option value="yes">
                {t("portfolioPlanning.simulator.okiYes")}
              </option>
              <option value="no">
                {t("portfolioPlanning.simulator.okiNo")}
              </option>
            </select>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            data-testid="simulator-compare-btn"
            disabled={loading}
            onClick={() => void handleCompare()}
          >
            {loading
              ? t("portfolioPlanning.simulator.comparing")
              : t("portfolioPlanning.simulator.compare")}
          </Button>
          <select
            aria-label={t("portfolioPlanning.simulator.sortLabel")}
            value={sortBy}
            onChange={(e) =>
              setSortBy(e.target.value as "kind" | "net" | "real")
            }
            className="min-h-[36px] rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1 text-xs"
          >
            <option value="kind">
              {t("portfolioPlanning.simulator.sortDefault")}
            </option>
            <option value="net">
              {t("portfolioPlanning.simulator.sortNet")}
            </option>
            <option value="real">
              {t("portfolioPlanning.simulator.sortReal")}
            </option>
          </select>
        </div>

        {error ? (
          <p className="text-xs text-[var(--tr-danger)]" role="alert">
            {error}
          </p>
        ) : null}

        {result ? (
          <div className="overflow-x-auto" data-testid="simulator-result">
            <table className="w-full text-left text-xs tabular-nums">
              <thead>
                <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                  <th className="py-2 pr-2">
                    {t("portfolioPlanning.simulator.colStrategy")}
                  </th>
                  <th className="py-2 pr-2">
                    {t("portfolioPlanning.simulator.colPaid")}
                  </th>
                  <th className="py-2 pr-2">
                    {t("portfolioPlanning.simulator.colNet")}
                  </th>
                  <th className="py-2 pr-2">
                    {t("portfolioPlanning.simulator.colReal")}
                  </th>
                  <th className="py-2 pr-2">
                    {t("portfolioPlanning.simulator.colSavedInterest")}
                  </th>
                  <th className="py-2 pr-2">
                    {t("portfolioPlanning.simulator.colTaxes")}
                  </th>
                  <th className="py-2 pr-2">
                    {t("portfolioPlanning.simulator.colLiquidOn")}
                  </th>
                  <th className="py-2 pr-2">
                    {t("portfolioPlanning.simulator.colBreakEven")}
                  </th>
                  <th className="py-2 pr-2">
                    {t("portfolioPlanning.simulator.colStatus")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {sortedScenarios.map((row) => {
                  let totalTax = 0n;
                  for (const tx of row.taxes) totalTax += BigInt(tx.amountMinor);
                  return (
                    <tr
                      key={row.kind}
                      className="border-b border-[var(--tr-border)]"
                    >
                      <td className="py-1.5 pr-2 font-medium">{row.kind}</td>
                      <td className="py-1.5 pr-2">
                        {formatMinorString(
                          row.paidMinor,
                          result.currency,
                          fmtLocale,
                        )}
                      </td>
                      <td className="py-1.5 pr-2 font-semibold">
                        {formatMinorString(
                          row.netMinor,
                          result.currency,
                          fmtLocale,
                        )}
                      </td>
                      <td className="py-1.5 pr-2">
                        {formatMinorString(
                          row.realMinor,
                          result.currency,
                          fmtLocale,
                        )}
                      </td>
                      <td className="py-1.5 pr-2">
                        {formatMinorString(
                          row.savedInterestMinor,
                          result.currency,
                          fmtLocale,
                        )}
                      </td>
                      <td className="py-1.5 pr-2">
                        {formatMinorString(
                          totalTax.toString(),
                          result.currency,
                          fmtLocale,
                        )}
                      </td>
                      <td className="py-1.5 pr-2">{row.liquidOn ?? "—"}</td>
                      <td className="py-1.5 pr-2">
                        {row.breakEvenBps !== null
                          ? `${(Number(row.breakEvenBps) / 100).toFixed(2)}%`
                          : "—"}
                      </td>
                      <td className="py-1.5 pr-2">
                        <Badge variant="outline">{row.status}</Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
