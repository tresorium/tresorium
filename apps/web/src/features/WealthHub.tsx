import { useQuery } from "@tanstack/react-query";
import type { View } from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  formatMoney,
  MoneyAmount,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowRight,
  Briefcase,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Coins,
  FileText,
  Info,
  Landmark,
  Plug,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Wallet,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import {
  evaluateWealthHubStatus,
  type WealthHubGapInput,
  type WealthTileId,
} from "../lib/wealthBreakdown.js";
import { financialQueryKey, STALE_TIME_MS } from "../queryClient.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

export interface WealthHubProps {
  readonly userId: string;
  readonly workspaceId: string;
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view: View;
  readonly investmentsModuleEnabled: boolean;
  readonly onNavigate: (path: string) => void;
  readonly onOpenSetup: () => void;
}

interface WealthAccountSummaryDto {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
  readonly balanceMinor?: string | null;
}

interface WealthNetWorthLatestDto {
  readonly days?: readonly {
    readonly day: string;
    readonly cashMinor: string;
    readonly brokerMinor: string;
    readonly manualCryptoMinor: string;
    readonly walletMinor: string | null;
    readonly metalsMinor: string;
    readonly propertyMinor: string;
    readonly bondsMinor: string;
    readonly receivablesMinor?: string;
    readonly liabilitiesMinor: string;
    readonly totalMinor: string;
    readonly isComplete?: boolean;
    readonly missing?: readonly WealthHubGapInput[];
  }[];
}

function formatOptionalMinor(
  minorStr: string | null | undefined,
  currency: string,
  fmtLocale: string,
): string | null {
  if (minorStr === null || minorStr === undefined) return null;
  try {
    return formatMoney({ minor: BigInt(minorStr), currency }, fmtLocale);
  } catch {
    return null;
  }
}

export function WealthHub({
  userId,
  workspaceId,
  locale,
  baseCurrency,
  view,
  investmentsModuleEnabled,
  onNavigate,
  onOpenSetup,
}: WealthHubProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);
  const scope = React.useMemo(
    () => ({ userId, workspaceId, view }),
    [userId, workspaceId, view],
  );

  const accountsQuery = useQuery({
    queryKey: financialQueryKey(scope, "wealth-hub-accounts"),
    staleTime: STALE_TIME_MS.liveBalance,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/accounts?view=${encodeURIComponent(view)}`,
        { credentials: "include", cache: "no-store", signal },
      );
      if (!res.ok) throw new Error(`HTTP_${res.status}`);
      const data = (await res.json()) as {
        accounts?: WealthAccountSummaryDto[];
      };
      return data.accounts ?? [];
    },
  });

  const netWorthQuery = useQuery({
    queryKey: financialQueryKey(scope, "wealth-hub-networth"),
    enabled: investmentsModuleEnabled,
    staleTime: STALE_TIME_MS.summary,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/net-worth/history?view=${encodeURIComponent(view)}`,
        { credentials: "include", cache: "no-store", signal },
      );
      if (!res.ok) throw new Error(`HTTP_${res.status}`);
      return (await res.json()) as WealthNetWorthLatestDto;
    },
  });

  const accounts = accountsQuery.data ?? [];
  const latestDay = netWorthQuery.data?.days?.at(-1) ?? null;

  const { sameCurrencyCashTotal, foreignUnvaluedAccountsCount } =
    React.useMemo(() => {
      let sum = 0n;
      let counted = 0;
      let foreignCount = 0;
      for (const acc of accounts) {
        if (acc.currency === baseCurrency) {
          if (acc.balanceMinor) {
            try {
              sum += BigInt(acc.balanceMinor);
              counted += 1;
            } catch {
              // Ignore malformed balance
            }
          }
        } else {
          foreignCount += 1;
        }
      }
      return {
        sameCurrencyCashTotal: counted > 0 ? sum : null,
        foreignUnvaluedAccountsCount: foreignCount,
      };
    }, [accounts, baseCurrency]);

  const valuationStatus = React.useMemo(
    () =>
      evaluateWealthHubStatus({
        latestDay,
        sameCurrencyCashTotal,
        foreignUnvaluedAccountsCount,
        investmentsModuleEnabled,
        netWorthError: netWorthQuery.isError,
      }),
    [
      latestDay,
      sameCurrencyCashTotal,
      foreignUnvaluedAccountsCount,
      investmentsModuleEnabled,
      netWorthQuery.isError,
    ],
  );

  const wealthSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (accountsQuery.isError || netWorthQuery.isError) return [];
    if (accountsQuery.isPending) return [];
    const sigs: TresoSignalId[] = [];
    if (accounts.length === 0) {
      sigs.push("day0_no_accounts");
    }
    if (valuationStatus.mode === "cash_only") {
      sigs.push("wealth_cash_only");
    } else if (valuationStatus.mode === "partial") {
      sigs.push("missing_valuations");
    }
    return sigs;
  }, [
    accountsQuery.isError,
    accountsQuery.isPending,
    netWorthQuery.isError,
    accounts.length,
    valuationStatus.mode,
  ]);

  useTresoScreen({
    screenId: "wealth",
    subTab: valuationStatus.mode,
    realSignals: wealthSignals,
    dataState:
      accountsQuery.isError || netWorthQuery.isError
        ? "error"
        : accountsQuery.isPending
          ? "loading"
          : accounts.length === 0
            ? "empty"
            : "ready",
  });

  const heroTotalMinor =
    latestDay?.totalMinor ??
    (sameCurrencyCashTotal !== null ? sameCurrencyCashTotal.toString() : null);

  const heroFormatted = formatOptionalMinor(
    heroTotalMinor,
    baseCurrency,
    fmtLocale,
  );

  const cryptoTotalMinor = React.useMemo(() => {
    if (!latestDay) return null;
    try {
      const manual = BigInt(latestDay.manualCryptoMinor);
      const wallet = latestDay.walletMinor ? BigInt(latestDay.walletMinor) : 0n;
      return (manual + wallet).toString();
    } catch {
      return null;
    }
  }, [latestDay]);

  const spokes: readonly {
    readonly id: string;
    readonly valuationKey?: WealthTileId;
    readonly path: string;
    readonly title: string;
    readonly description: string;
    readonly value: string | null;
    readonly icon: React.JSX.Element;
    readonly alwaysAvailable: boolean;
  }[] = [
    {
      id: "accounts",
      valuationKey: "accounts",
      path: "/accounts",
      title: t("nav.accounts"),
      description: t("wealthHub.tiles.accountsDesc", {
        count: accounts.length,
      }),
      value: formatOptionalMinor(
        latestDay?.cashMinor ??
          (sameCurrencyCashTotal !== null
            ? sameCurrencyCashTotal.toString()
            : null),
        baseCurrency,
        fmtLocale,
      ),
      icon: <Wallet className="h-5 w-5" aria-hidden="true" />,
      alwaysAvailable: true,
    },
    {
      id: "valuations",
      path: "/valuations",
      title: t("nav.valuations"),
      description: t("wealthHub.tiles.valuationsDesc"),
      value: null,
      icon: <TrendingUp className="h-5 w-5" aria-hidden="true" />,
      alwaysAvailable: true,
    },
    ...(investmentsModuleEnabled
      ? [
          {
            id: "net_worth",
            valuationKey: "net_worth" as const,
            path: "/net-worth",
            title: t("nav.netWorth"),
            description: t("wealthHub.tiles.netWorthDesc"),
            value: latestDay
              ? formatOptionalMinor(latestDay.totalMinor, baseCurrency, fmtLocale)
              : null,
            icon: <TrendingUp className="h-5 w-5" aria-hidden="true" />,
            alwaysAvailable: false,
          },
          {
            id: "investments",
            valuationKey: "investments" as const,
            path: "/investments",
            title: t("nav.investments"),
            description: t("wealthHub.tiles.investmentsDesc"),
            value: formatOptionalMinor(
              latestDay?.brokerMinor,
              baseCurrency,
              fmtLocale,
            ),
            icon: <Briefcase className="h-5 w-5" aria-hidden="true" />,
            alwaysAvailable: false,
          },
          {
            id: "bonds",
            valuationKey: "bonds" as const,
            path: "/bonds",
            title: t("nav.bonds"),
            description: t("wealthHub.tiles.bondsDesc"),
            value: formatOptionalMinor(
              latestDay?.bondsMinor,
              baseCurrency,
              fmtLocale,
            ),
            icon: <Landmark className="h-5 w-5" aria-hidden="true" />,
            alwaysAvailable: false,
          },
          {
            id: "retirement",
            path: "/retirement",
            title: t("nav.retirement"),
            description: t("wealthHub.tiles.retirementDesc"),
            value: null,
            icon: <ShieldCheck className="h-5 w-5" aria-hidden="true" />,
            alwaysAvailable: false,
          },
          {
            id: "crypto",
            valuationKey: "crypto" as const,
            path: "/crypto",
            title: t("nav.crypto"),
            description: t("wealthHub.tiles.cryptoDesc"),
            value: formatOptionalMinor(
              cryptoTotalMinor,
              baseCurrency,
              fmtLocale,
            ),
            icon: <Wallet className="h-5 w-5" aria-hidden="true" />,
            alwaysAvailable: false,
          },
          {
            id: "metals",
            valuationKey: "metals" as const,
            path: "/metals",
            title: t("nav.metals"),
            description: t("wealthHub.tiles.metalsDesc"),
            value: formatOptionalMinor(
              latestDay?.metalsMinor,
              baseCurrency,
              fmtLocale,
            ),
            icon: <Coins className="h-5 w-5" aria-hidden="true" />,
            alwaysAvailable: false,
          },
          {
            id: "property",
            valuationKey: "property" as const,
            path: "/property",
            title: t("nav.property"),
            description: t("wealthHub.tiles.propertyDesc"),
            value: formatOptionalMinor(
              latestDay?.propertyMinor,
              baseCurrency,
              fmtLocale,
            ),
            icon: <Building2 className="h-5 w-5" aria-hidden="true" />,
            alwaysAvailable: false,
          },
          {
            id: "tax_report",
            path: "/tax",
            title: t("nav.taxReport"),
            description: t("wealthHub.tiles.taxDesc"),
            value: null,
            icon: <FileText className="h-5 w-5" aria-hidden="true" />,
            alwaysAvailable: false,
          },
        ]
      : []),
  ];

  const isLoading =
    accountsQuery.isPending ||
    (investmentsModuleEnabled && netWorthQuery.isPending);
  const [showAllDay0Tools, setShowAllDay0Tools] = React.useState(false);

  const isWealthDay0 =
    !isLoading &&
    accounts.length === 0 &&
    valuationStatus.mode === "empty";

  const starterSpokeIds = new Set(["accounts", "investments", "property"]);
  const primaryDay0Spokes = spokes.filter((s) => starterSpokeIds.has(s.id));
  const extraDay0Spokes = spokes.filter((s) => !starterSpokeIds.has(s.id));

  const isPlainLeftClick = (event: React.MouseEvent): boolean =>
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey;

  const renderSpokeTile = (tile: (typeof spokes)[number]) => {
    const tileState = tile.valuationKey
      ? valuationStatus.tileStates[tile.valuationKey]
      : null;
    const href =
      isWealthDay0 && tile.id === "accounts"
        ? "/accounts?create=1&returnTo=%2Fwealth"
        : tile.path;
    return (
      <a
        key={tile.id}
        href={href}
        data-interactive="true"
        data-testid={`wealth-hub-tile-${tile.id}`}
        data-valuation-state={tileState ?? undefined}
        onClick={(event) => {
          if (isPlainLeftClick(event)) {
            event.preventDefault();
            onNavigate(href);
          }
        }}
        className="tr-card flex flex-col justify-between gap-4 text-left no-underline"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]">
            {tile.icon}
          </div>
          <ArrowRight
            className="h-4 w-4 shrink-0 text-[var(--tr-fg-subtle)]"
            aria-hidden="true"
          />
        </div>
        <div className="space-y-1">
          <p className="tr-heading text-base font-semibold">{tile.title}</p>
          <p className="tr-muted text-xs leading-relaxed">{tile.description}</p>
        </div>
        {tile.valuationKey && !isWealthDay0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {tileState === "unvalued" || !tile.value ? (
              <Badge
                variant="outline"
                data-testid={`wealth-hub-tile-status-${tile.id}`}
              >
                {t("wealthHub.tileNoValuation")}
              </Badge>
            ) : (
              <>
                <MoneyAmount as="p" className="tr-balance-kpi text-base">
                  {tile.value}
                </MoneyAmount>
                {tileState === "partial" ? (
                  <Badge
                    variant="warn"
                    data-testid={`wealth-hub-tile-status-${tile.id}`}
                  >
                    {t("wealthHub.tilePartialBadge")}
                  </Badge>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </a>
    );
  };

  const heroHeadingLabel =
    valuationStatus.mode === "cash_only" || valuationStatus.mode === "error"
      ? t("wealthHub.heroCashOnlyLabel", { currency: baseCurrency })
      : t("wealthHub.heroLabel");

  const heroStatusText = React.useMemo(() => {
    switch (valuationStatus.mode) {
      case "complete":
        return t("wealthHub.statusComplete", {
          day: valuationStatus.asOfDay ?? "",
        });
      case "partial":
        return t("wealthHub.statusPartial", {
          day: valuationStatus.asOfDay ?? "",
          count: valuationStatus.missingCount,
        });
      case "error":
        return t("wealthHub.statusNetWorthError", { currency: baseCurrency });
      case "cash_only":
        return investmentsModuleEnabled
          ? t("wealthHub.statusCashOnlyNoSnapshot", { currency: baseCurrency })
          : t("wealthHub.statusCashOnlyModuleOff", { currency: baseCurrency });
      case "empty":
        return null;
    }
  }, [valuationStatus, investmentsModuleEnabled, baseCurrency, t]);

  return (
    <div className="space-y-6" data-testid="wealth-hub-page">
      <section className="tr-hero space-y-4" data-testid="wealth-hub-hero">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5">
            <h1 className="tr-heading text-xl font-bold tracking-tight text-[var(--tr-hero-fg)] sm:text-2xl">
              {heroHeadingLabel}
            </h1>
            {isLoading ? (
              <div
                className="tr-skeleton h-12 w-56 rounded-[var(--tr-radius-sm)] opacity-35"
                aria-hidden="true"
              />
            ) : heroFormatted ? (
              <MoneyAmount
                as="p"
                className="tr-balance-hero text-[var(--tr-hero-fg)]"
              >
                {heroFormatted}
              </MoneyAmount>
            ) : (
              <p className="tr-hero-muted text-sm font-medium">
                {t("wealthHub.noBalancesYet")}
              </p>
            )}
            {!isLoading && heroStatusText ? (
              <div
                className="flex flex-wrap items-center gap-2 pt-0.5"
                data-testid="wealth-hub-valuation-status"
                data-valuation-state={valuationStatus.mode}
              >
                <span className="tr-hero-pill inline-flex items-center gap-1.5 text-xs font-medium">
                  {valuationStatus.mode === "complete" ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  ) : valuationStatus.mode === "partial" ||
                    valuationStatus.mode === "error" ? (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  ) : (
                    <Info className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  )}
                  <span>{heroStatusText}</span>
                </span>
                {(valuationStatus.mode === "cash_only" ||
                  valuationStatus.mode === "error") &&
                foreignUnvaluedAccountsCount > 0 ? (
                  <span className="tr-hero-pill text-xs">
                    {t("wealthHub.statusForeignExcluded", {
                      count: foreignUnvaluedAccountsCount,
                    })}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isWealthDay0 ? (
              <Button
                variant="secondary"
                size="md"
                data-testid="wealth-hub-day0-add-account-btn"
                onClick={() => onNavigate("/accounts?create=1&returnTo=%2Fwealth")}
                className="min-h-[44px]"
              >
                <Wallet className="h-4 w-4" aria-hidden="true" />
                <span>{t("accounts.createFirst")}</span>
              </Button>
            ) : (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="wealth-hub-open-valuations-btn"
                  onClick={() => onNavigate("/valuations")}
                >
                  <TrendingUp className="h-4 w-4" aria-hidden="true" />
                  <span>{t("wealthHub.updateValuations")}</span>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="wealth-hub-open-connections-btn"
                  onClick={() => onNavigate("/connections")}
                >
                  <Plug className="h-4 w-4" aria-hidden="true" />
                  <span>{t("wealthHub.dataConnections")}</span>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onNavigate("/accounts")}
                >
                  <Wallet className="h-4 w-4" aria-hidden="true" />
                  <span>{t("wealthHub.manageAccounts")}</span>
                </Button>
              </>
            )}
          </div>
        </div>
        <p className="tr-hero-muted text-xs">
          {t("wealthHub.heroDescription")}
        </p>
      </section>

      {isWealthDay0 ? (
        <section data-testid="wealth-hub-day0" className="space-y-4">
          <div className="space-y-1">
            <h2 className="tr-heading text-base font-bold">
              {t("wealthHub.day0Title")}
            </h2>
            <p className="tr-muted text-xs">{t("wealthHub.day0Subtitle")}</p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {primaryDay0Spokes.map(renderSpokeTile)}

            {!investmentsModuleEnabled ? (
              <Card
                data-testid="wealth-hub-enable-investments-card"
                className="sm:col-span-2"
              >
                <CardHeader>
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle>{t("wealthHub.enableInvestmentsTitle")}</CardTitle>
                    <Badge variant="outline">{t("common.optIn")}</Badge>
                  </div>
                  <CardDescription>
                    {t("wealthHub.enableInvestmentsDescription")}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid="wealth-hub-enable-investments-btn"
                    onClick={onOpenSetup}
                  >
                    <Sparkles className="h-4 w-4" aria-hidden="true" />
                    <span>{t("wealthHub.enableInvestmentsAction")}</span>
                  </Button>
                </CardContent>
              </Card>
            ) : null}
          </div>

          {extraDay0Spokes.length > 0 ? (
            <div className="space-y-3">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="wealth-hub-show-all-tools"
                aria-expanded={showAllDay0Tools}
                onClick={() => setShowAllDay0Tools((v) => !v)}
                className="min-h-[44px]"
              >
                <span>
                  {showAllDay0Tools
                    ? t("wealthHub.hideAllTools")
                    : t("wealthHub.showAllTools", {
                        count: extraDay0Spokes.length,
                      })}
                </span>
                {showAllDay0Tools ? (
                  <ChevronUp className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-4 w-4" aria-hidden="true" />
                )}
              </Button>
              {showAllDay0Tools ? (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {extraDay0Spokes.map(renderSpokeTile)}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : (
        <section className="space-y-3">
          <h2 className="tr-heading text-base font-bold">
            {t("wealthHub.toolsHeading")}
          </h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {spokes.map(renderSpokeTile)}

            {!investmentsModuleEnabled ? (
              <Card
                data-testid="wealth-hub-enable-investments-card"
                className="sm:col-span-2"
              >
                <CardHeader>
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle>{t("wealthHub.enableInvestmentsTitle")}</CardTitle>
                    <Badge variant="outline">{t("common.optIn")}</Badge>
                  </div>
                  <CardDescription>
                    {t("wealthHub.enableInvestmentsDescription")}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid="wealth-hub-enable-investments-btn"
                    onClick={onOpenSetup}
                  >
                    <Sparkles className="h-4 w-4" aria-hidden="true" />
                    <span>{t("wealthHub.enableInvestmentsAction")}</span>
                  </Button>
                </CardContent>
              </Card>
            ) : null}
          </div>
        </section>
      )}
    </div>
  );
}
