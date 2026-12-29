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

export interface FireProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly suggestedLiquidMinor?: string;
}

interface FireApiResult {
  readonly preset: string;
  readonly currency: string;
  readonly ownerOccupiedHomeExcluded: true;
  readonly targetMinor: string;
  readonly coverage: { readonly n: string; readonly d: string } | null;
  readonly goalYear: number | null;
  readonly extraMonthlyMinor: string | null;
  readonly bridgeMinor: string;
  readonly depletionDay: string | null;
  readonly debtFreeDay: string | null;
  readonly nominalMinor: readonly string[];
  readonly realMinor: readonly string[];
  readonly assumptions: readonly string[];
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

export function Fire({
  locale,
  baseCurrency,
  suggestedLiquidMinor,
}: FireProps): React.ReactElement {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [preset, setPreset] = React.useState<
    "base" | "cautious" | "optimistic" | "custom" | "stress"
  >("base");
  const [usingSampleDefaults, setUsingSampleDefaults] = React.useState(true);
  const [startDay, setStartDay] = React.useState("2027-01-01");
  const [annualGapMajor, setAnnualGapMajor] = React.useState("60000");
  const [withdrawalPct, setWithdrawalPct] = React.useState("4");
  const [horizonMonths, setHorizonMonths] = React.useState("120");
  const [monthlyReturnBps, setMonthlyReturnBps] = React.useState("");
  const [monthlyInflationBps, setMonthlyInflationBps] = React.useState("25");
  const [presetDeltaBps, setPresetDeltaBps] = React.useState("");
  const [stressMonth, setStressMonth] = React.useState("");
  const [stressDropPct, setStressDropPct] = React.useState("");
  const [liquidMajor, setLiquidMajor] = React.useState("100000");
  const [ikeMajor, setIkeMajor] = React.useState("50000");
  const [ikeAvailableDay, setIkeAvailableDay] = React.useState("2035-01-01");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<FireApiResult | null>(null);

  const hasSuggestedLiquid =
    suggestedLiquidMinor !== undefined && BigInt(suggestedLiquidMinor) > 0n;

  const handleApplyActualLiquid = (): void => {
    if (!hasSuggestedLiquid || !suggestedLiquidMinor) return;
    const minor = BigInt(suggestedLiquidMinor);
    const whole = minor / 100n;
    const frac = (minor % 100n).toString().padStart(2, "0");
    setLiquidMajor(frac === "00" ? whole.toString() : `${whole.toString()}.${frac}`);
    setUsingSampleDefaults(false);
  };

  const handleSimulate = async (): Promise<void> => {
    setError(null);
    const annualGapMinor = parseStrictMajorToMinor(annualGapMajor);
    const liquidMinor = parseStrictMajorToMinor(liquidMajor);
    const ikeMinor = parseStrictMajorToMinor(ikeMajor);
    const nMonths = parseStrictInt(horizonMonths);
    const wdPctNum = parseStrictInt(withdrawalPct);
    const growthBps = parseStrictInt(monthlyReturnBps);
    const infBps = parseStrictInt(monthlyInflationBps);

    if (
      annualGapMinor === null ||
      liquidMinor === null ||
      ikeMinor === null ||
      nMonths === null ||
      nMonths < 1 ||
      nMonths > 600 ||
      wdPctNum === null ||
      wdPctNum <= 0 ||
      growthBps === null ||
      infBps === null ||
      !/^\d{4}-\d{2}-\d{2}$/.test(startDay) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(ikeAvailableDay)
    ) {
      setError(t("portfolioPlanning.fire.error"));
      setResult(null);
      return;
    }

    const payload: Record<string, unknown> = {
      preset,
      startDay,
      horizonMonths: nMonths,
      currency: baseCurrency,
      annualGapMinor,
      withdrawalRate: { n: String(wdPctNum), d: "100" },
      accounts: [
        {
          id: "liquid-taxable",
          kind: "taxable",
          valueMinor: liquidMinor,
          availableDay: startDay,
        },
        {
          id: "ike-account",
          kind: "ike",
          valueMinor: ikeMinor,
          availableDay: ikeAvailableDay,
        },
      ],
      months: Array.from({ length: nMonths }, () => ({
        incomeMinor: "0",
        expenseMinor: (BigInt(annualGapMinor) / 12n).toString(),
        debtMinor: "0",
        contributionMinor: "0",
        pensionMinor: "0",
        growth: { n: String(growthBps), d: "10000" },
        inflation: { n: String(infBps), d: "10000" },
        taxMinor: "0",
        feesMinor: "0",
      })),
    };

    if (preset === "cautious" || preset === "optimistic") {
      const delta = parseStrictInt(presetDeltaBps);
      if (delta === null) {
        setError(t("portfolioPlanning.fire.error"));
        setResult(null);
        return;
      }
      payload.presetReturnDelta = { n: String(delta), d: "10000" };
    } else if (preset === "stress") {
      const sMonth = parseStrictInt(stressMonth);
      const sDrop = parseStrictInt(stressDropPct);
      if (
        sMonth === null ||
        sMonth < 0 ||
        sMonth >= nMonths ||
        sDrop === null ||
        sDrop <= 0 ||
        sDrop > 100
      ) {
        setError(t("portfolioPlanning.fire.error"));
        setResult(null);
        return;
      }
      payload.stressMonth = sMonth;
      payload.stressDrop = { n: String(sDrop), d: "100" };
    }

    setLoading(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const response = await fetch("/api/v1/portfolio-plans/fire", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        setError(t("portfolioPlanning.fire.error"));
        setResult(null);
        return;
      }
      setResult((await response.json()) as FireApiResult);
    } catch {
      setError(t("portfolioPlanning.fire.error"));
      setResult(null);
    } finally {
      setLoading(false);
    }
  };

  const lastNominal =
    result && result.nominalMinor.length > 0
      ? result.nominalMinor[result.nominalMinor.length - 1]!
      : null;
  const lastReal =
    result && result.realMinor.length > 0
      ? result.realMinor[result.realMinor.length - 1]!
      : null;
  const coveragePct =
    result?.coverage && BigInt(result.coverage.d) > 0n
      ? `${Number((BigInt(result.coverage.n) * 10000n) / BigInt(result.coverage.d)) / 100}%`
      : "—";

  return (
    <Card data-testid="fire-panel">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>{t("portfolioPlanning.fire.title")}</CardTitle>
            <CardDescription>
              {t("portfolioPlanning.fire.subtitle")}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={usingSampleDefaults ? "warn" : "accent"} data-testid="fire-data-origin-badge">
              {usingSampleDefaults
                ? t("portfolioPlanning.fire.sampleBadge")
                : t("portfolioPlanning.fire.customBadge")}
            </Badge>
            <Badge variant="outline">
              {t("portfolioPlanning.fire.noGuaranteeBadge")}
            </Badge>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div
          role="status"
          data-testid="fire-sample-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-3 py-2.5 text-xs text-[var(--tr-fg-muted)]"
        >
          <span>
            {usingSampleDefaults
              ? t("portfolioPlanning.fire.sampleNotice")
              : t("portfolioPlanning.fire.customNotice")}
          </span>
          {hasSuggestedLiquid ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="fire-load-actual-btn"
              onClick={handleApplyActualLiquid}
            >
              {t("portfolioPlanning.fire.loadActualBalances")}
            </Button>
          ) : null}
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.fire.presetLabel")}</span>
            <select
              data-testid="fire-preset-select"
              value={preset}
              onChange={(e) =>
                setPreset(
                  e.target.value as
                    | "base"
                    | "cautious"
                    | "optimistic"
                    | "custom"
                    | "stress",
                )
              }
              className="tr-input w-full px-3 py-2 text-sm"
            >
              <option value="base">
                {t("portfolioPlanning.fire.presetBase")}
              </option>
              <option value="cautious">
                {t("portfolioPlanning.fire.presetCautious")}
              </option>
              <option value="optimistic">
                {t("portfolioPlanning.fire.presetOptimistic")}
              </option>
              <option value="custom">
                {t("portfolioPlanning.fire.presetCustom")}
              </option>
              <option value="stress">
                {t("portfolioPlanning.fire.presetStress")}
              </option>
            </select>
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.fire.startDateLabel")}</span>
            <input
              type="text"
              value={startDay}
              onChange={(e) => {
                setStartDay(e.target.value);
                setUsingSampleDefaults(false);
              }}
              className="tr-input w-full px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.fire.annualGapLabel")}</span>
            <input
              type="text"
              data-testid="fire-annual-gap-input"
              value={annualGapMajor}
              onChange={(e) => {
                setAnnualGapMajor(e.target.value);
                setUsingSampleDefaults(false);
              }}
              className="tr-input w-full px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.fire.withdrawalLabel")}</span>
            <input
              type="text"
              data-testid="fire-withdrawal-input"
              value={withdrawalPct}
              onChange={(e) => {
                setWithdrawalPct(e.target.value);
                setUsingSampleDefaults(false);
              }}
              className="tr-input w-full px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.fire.horizonLabel")}</span>
            <input
              type="text"
              value={horizonMonths}
              onChange={(e) => {
                setHorizonMonths(e.target.value);
                setUsingSampleDefaults(false);
              }}
              className="tr-input w-full px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.fire.liquidLabel")}</span>
            <input
              type="text"
              value={liquidMajor}
              onChange={(e) => {
                setLiquidMajor(e.target.value);
                setUsingSampleDefaults(false);
              }}
              className="tr-input w-full px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.fire.ikeLabel")}</span>
            <input
              type="text"
              value={ikeMajor}
              onChange={(e) => {
                setIkeMajor(e.target.value);
                setUsingSampleDefaults(false);
              }}
              className="tr-input w-full px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.fire.ikeAvailableLabel")}</span>
            <input
              type="text"
              value={ikeAvailableDay}
              onChange={(e) => {
                setIkeAvailableDay(e.target.value);
                setUsingSampleDefaults(false);
              }}
              className="tr-input w-full px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.fire.returnBpsLabel")}</span>
            <input
              type="text"
              data-testid="fire-return-bps-input"
              placeholder={t("portfolioPlanning.fire.returnBpsPlaceholder")}
              value={monthlyReturnBps}
              onChange={(e) => setMonthlyReturnBps(e.target.value)}
              className="tr-input w-full px-3 py-2 text-sm tabular-nums"
            />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>{t("portfolioPlanning.fire.inflationBpsLabel")}</span>
            <input
              type="text"
              value={monthlyInflationBps}
              onChange={(e) => setMonthlyInflationBps(e.target.value)}
              className="tr-input w-full px-3 py-2 text-sm tabular-nums"
            />
          </label>
          {preset === "cautious" || preset === "optimistic" ? (
            <label className="space-y-1 text-xs font-medium">
              <span>{t("portfolioPlanning.fire.presetDeltaLabel")}</span>
              <input
                type="text"
                placeholder={preset === "cautious" ? "-10" : "10"}
                value={presetDeltaBps}
                onChange={(e) => setPresetDeltaBps(e.target.value)}
                className="tr-input w-full px-3 py-2 text-sm tabular-nums"
              />
            </label>
          ) : null}
          {preset === "stress" ? (
            <>
              <label className="space-y-1 text-xs font-medium">
                <span>{t("portfolioPlanning.fire.stressMonthLabel")}</span>
                <input
                  type="text"
                  placeholder="0"
                  value={stressMonth}
                  onChange={(e) => setStressMonth(e.target.value)}
                  className="tr-input w-full px-3 py-2 text-sm tabular-nums"
                />
              </label>
              <label className="space-y-1 text-xs font-medium">
                <span>{t("portfolioPlanning.fire.stressDropLabel")}</span>
                <input
                  type="text"
                  placeholder="20"
                  value={stressDropPct}
                  onChange={(e) => setStressDropPct(e.target.value)}
                  className="tr-input w-full px-3 py-2 text-sm tabular-nums"
                />
              </label>
            </>
          ) : null}
        </div>

        <Button
          type="button"
          data-testid="fire-simulate-btn"
          disabled={loading}
          onClick={() => void handleSimulate()}
        >
          {loading
            ? t("portfolioPlanning.fire.simulating")
            : t("portfolioPlanning.fire.simulate")}
        </Button>

        {error ? (
          <p className="text-xs text-[var(--tr-danger)]" role="alert">
            {error}
          </p>
        ) : null}

        {result ? (
          <div
            className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4"
            data-testid="fire-result"
          >
            <div>
              <div className="text-[var(--tr-fg-muted)]">
                {t("portfolioPlanning.fire.targetLabel")}
              </div>
              <div className="text-sm font-semibold tabular-nums">
                <MoneyAmount>
                  {formatMinorString(result.targetMinor, result.currency, fmtLocale)}
                </MoneyAmount>
              </div>
            </div>
            <div>
              <div className="text-[var(--tr-fg-muted)]">
                {t("portfolioPlanning.fire.coverageLabel")}
              </div>
              <div className="text-sm font-semibold tabular-nums">
                {coveragePct}
              </div>
            </div>
            <div>
              <div className="text-[var(--tr-fg-muted)]">
                {t("portfolioPlanning.fire.bridgeLabel")}
              </div>
              <div className="text-sm font-semibold tabular-nums">
                <MoneyAmount>
                  {formatMinorString(result.bridgeMinor, result.currency, fmtLocale)}
                </MoneyAmount>
              </div>
            </div>
            <div>
              <div className="text-[var(--tr-fg-muted)]">
                {t("portfolioPlanning.fire.extraMonthlyLabel")}
              </div>
              <div className="text-sm font-semibold tabular-nums">
                {result.extraMonthlyMinor !== null ? (
                  <MoneyAmount>
                    {formatMinorString(
                      result.extraMonthlyMinor,
                      result.currency,
                      fmtLocale,
                    )}
                  </MoneyAmount>
                ) : (
                  "—"
                )}
              </div>
            </div>
            <div>
              <div className="text-[var(--tr-fg-muted)]">
                {t("portfolioPlanning.fire.goalYearLabel")}
              </div>
              <div className="text-sm font-semibold tabular-nums">
                {result.goalYear ?? "—"}
              </div>
            </div>
            <div>
              <div className="text-[var(--tr-fg-muted)]">
                {t("portfolioPlanning.fire.depletionLabel")}
              </div>
              <div className="text-sm font-semibold tabular-nums">
                {result.depletionDay ?? "—"} / {result.debtFreeDay ?? "—"}
              </div>
            </div>
            <div>
              <div className="text-[var(--tr-fg-muted)]">
                {t("portfolioPlanning.fire.finalNominalLabel")}
              </div>
              <div className="text-sm font-semibold tabular-nums">
                {lastNominal !== null ? (
                  <MoneyAmount>
                    {formatMinorString(lastNominal, result.currency, fmtLocale)}
                  </MoneyAmount>
                ) : (
                  "—"
                )}
              </div>
            </div>
            <div>
              <div className="text-[var(--tr-fg-muted)]">
                {t("portfolioPlanning.fire.finalRealLabel")}
              </div>
              <div className="text-sm font-semibold tabular-nums">
                {lastReal !== null ? (
                  <MoneyAmount>
                    {formatMinorString(lastReal, result.currency, fmtLocale)}
                  </MoneyAmount>
                ) : (
                  "—"
                )}
              </div>
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
