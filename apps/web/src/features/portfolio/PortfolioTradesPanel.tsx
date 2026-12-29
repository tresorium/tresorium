import { useVirtualizer } from "@tanstack/react-virtual";
import type { TradeKind, TradeStatus } from "@tresorium/core";
import { Badge, Button, formatMoney, MoneyAmount } from "@tresorium/ui";
import { Trash2 } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";

export interface PortfolioTradeRow {
  readonly id: string;
  readonly occurredAt: string;
  readonly taxDay: string;
  readonly sequence: number;
  readonly kind: TradeKind;
  readonly status: TradeStatus;
  readonly version: number;
  readonly instrumentSymbol: string | null;
  readonly instrumentIsin: string | null;
  readonly quantity: { readonly atoms: string; readonly scale: number } | null;
  readonly splitRatio: { readonly n: string; readonly d: string } | null;
  readonly gross: { readonly minor: string; readonly currency: string } | null;
  readonly fee: { readonly minor: string; readonly currency: string } | null;
  readonly linkedTransactionId: string | null;
  readonly cashPosted: boolean;
  readonly externalId: string | null;
}

export interface PortfolioTradesPanelProps {
  readonly trades: readonly PortfolioTradeRow[];
  readonly fmtLocale: string;
  readonly canMutate: boolean;
  readonly actionBusyId: string | null;
  readonly onVoidTrade: (trade: PortfolioTradeRow) => void;
  readonly formatQtyAtoms: (atoms: string, scale: number, locale: string) => string;
  readonly formatIsoInstantShort: (iso: string, locale: string) => string;
  readonly tradeBadgeVariant: (
    kind: TradeKind,
  ) => "default" | "accent" | "warn" | "danger" | "outline";
  readonly tradeStatusVariant: (
    status: TradeStatus,
  ) => "default" | "accent" | "warn" | "danger" | "outline";
}

const VIRTUALIZE_THRESHOLD = 40;

function formatMinorSafe(minor: string, currency: string, locale: string): string {
  try {
    return formatMoney({ minor: BigInt(minor), currency }, locale);
  } catch {
    return `${minor} ${currency}`;
  }
}

export function PortfolioTradesPanel({
  trades,
  fmtLocale,
  canMutate,
  actionBusyId,
  onVoidTrade,
  formatQtyAtoms,
  formatIsoInstantShort,
  tradeBadgeVariant,
  tradeStatusVariant,
}: PortfolioTradesPanelProps): React.JSX.Element {
  const { t } = useTranslation();
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const useVirtual = trades.length > VIRTUALIZE_THRESHOLD;

  const rowVirtualizer = useVirtualizer({
    count: useVirtual ? trades.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 56,
    overscan: 8,
  });

  const renderTradeRow = (tr: PortfolioTradeRow) => {
    const qtyOrRatio = tr.quantity
      ? formatQtyAtoms(tr.quantity.atoms, tr.quantity.scale, fmtLocale)
      : tr.splitRatio
        ? `${tr.splitRatio.n}:${tr.splitRatio.d}`
        : "—";
    const grossText = tr.gross
      ? formatMinorSafe(tr.gross.minor, tr.gross.currency, fmtLocale)
      : "—";
    const feeText = tr.fee
      ? formatMinorSafe(tr.fee.minor, tr.fee.currency, fmtLocale)
      : "—";
    const cashLabel = tr.linkedTransactionId
      ? t("portfolio.cashLinked")
      : tr.cashPosted
        ? t("portfolio.cashPosted")
        : t("portfolio.cashLedgerOnly");

    return (
      <tr
        key={tr.id}
        data-testid={`trade-row-${tr.id}`}
        className="align-top"
      >
        <td className="py-2.5 pr-3 whitespace-nowrap">
          <div className="tr-tabular font-medium">
            {formatIsoInstantShort(tr.occurredAt, fmtLocale)}
          </div>
          <div className="tr-muted tr-tabular text-[11px]">
            {t("portfolio.taxDayMeta", {
              day: tr.taxDay,
              seq: tr.sequence,
            })}
          </div>
        </td>
        <td className="py-2.5 pr-3 whitespace-nowrap">
          <div className="flex flex-wrap items-center gap-1">
            <Badge variant={tradeBadgeVariant(tr.kind)}>
              {t(`portfolio.tradeKinds.${tr.kind}`)}
            </Badge>
            {tr.status !== "active" ? (
              <Badge variant={tradeStatusVariant(tr.status)}>
                {t(`portfolio.tradeStatuses.${tr.status}`)}
              </Badge>
            ) : null}
            <span className="tr-muted tr-tabular">v{tr.version}</span>
          </div>
        </td>
        <td className="py-2.5 pr-3">
          {tr.instrumentSymbol ? (
            <div>
              <span className="font-semibold">{tr.instrumentSymbol}</span>
              {tr.instrumentIsin ? (
                <span className="tr-muted ml-1.5 tr-tabular">
                  {tr.instrumentIsin}
                </span>
              ) : null}
            </div>
          ) : (
            <span className="tr-muted">—</span>
          )}
        </td>
        <td className="py-2.5 pr-3 text-right tr-tabular font-semibold whitespace-nowrap">
          {qtyOrRatio}
        </td>
        <td className="py-2.5 pr-3 text-right tr-tabular whitespace-nowrap">
          <MoneyAmount>{grossText}</MoneyAmount>
        </td>
        <td className="py-2.5 pr-3 text-right tr-tabular whitespace-nowrap">
          <MoneyAmount>{feeText}</MoneyAmount>
        </td>
        <td className="py-2.5 pr-3">
          <Badge variant="outline">{cashLabel}</Badge>
          {tr.externalId ? (
            <div className="tr-muted mt-0.5 max-w-[160px] truncate text-[11px]">
              {tr.externalId}
            </div>
          ) : null}
        </td>
        <td className="py-2.5 text-right whitespace-nowrap">
          {canMutate && tr.status === "active" ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={actionBusyId === tr.id}
              onClick={() => onVoidTrade(tr)}
              data-testid={`trade-void-${tr.id}`}
            >
              <Trash2
                className="h-3.5 w-3.5 text-[var(--tr-danger)]"
                aria-hidden="true"
              />
              {t("portfolio.voidTradeButton")}
            </Button>
          ) : (
            <span className="tr-muted">—</span>
          )}
        </td>
      </tr>
    );
  };

  const renderTradeCard = (tr: PortfolioTradeRow) => {
    const qtyOrRatio = tr.quantity
      ? formatQtyAtoms(tr.quantity.atoms, tr.quantity.scale, fmtLocale)
      : tr.splitRatio
        ? `${tr.splitRatio.n}:${tr.splitRatio.d}`
        : "—";
    const grossText = tr.gross
      ? formatMinorSafe(tr.gross.minor, tr.gross.currency, fmtLocale)
      : "—";
    const feeText = tr.fee
      ? formatMinorSafe(tr.fee.minor, tr.fee.currency, fmtLocale)
      : "—";
    const cashLabel = tr.linkedTransactionId
      ? t("portfolio.cashLinked")
      : tr.cashPosted
        ? t("portfolio.cashPosted")
        : t("portfolio.cashLedgerOnly");

    return (
      <div
        key={`card-${tr.id}`}
        className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-2"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-semibold text-sm text-[var(--tr-fg)]">
                {tr.instrumentSymbol ?? "—"}
              </span>
              <Badge variant={tradeBadgeVariant(tr.kind)}>
                {t(`portfolio.tradeKinds.${tr.kind}`)}
              </Badge>
              {tr.status !== "active" ? (
                <Badge variant={tradeStatusVariant(tr.status)}>
                  {t(`portfolio.tradeStatuses.${tr.status}`)}
                </Badge>
              ) : null}
            </div>
            <p className="tr-muted tr-tabular text-[11px]">
              {formatIsoInstantShort(tr.occurredAt, fmtLocale)} ·{" "}
              {t("portfolio.taxDayMeta", { day: tr.taxDay, seq: tr.sequence })}
            </p>
          </div>
          <MoneyAmount className="shrink-0 font-semibold tr-tabular text-sm text-[var(--tr-fg)]">
            {grossText}
          </MoneyAmount>
        </div>
        <dl className="grid grid-cols-3 gap-2 tr-tabular">
          <div>
            <dt className="tr-muted">{t("portfolio.table.quantityOrRatio")}</dt>
            <dd className="font-semibold">{qtyOrRatio}</dd>
          </div>
          <div>
            <dt className="tr-muted">{t("portfolio.table.fee")}</dt>
            <dd>
              <MoneyAmount>{feeText}</MoneyAmount>
            </dd>
          </div>
          <div className="text-right">
            <dt className="tr-muted">{t("portfolio.table.cashState")}</dt>
            <dd>{cashLabel}</dd>
          </div>
        </dl>
        {canMutate && tr.status === "active" ? (
          <div className="flex justify-end border-t border-[var(--tr-border)] pt-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={actionBusyId === tr.id}
              onClick={() => onVoidTrade(tr)}
            >
              <Trash2
                className="h-3.5 w-3.5 text-[var(--tr-danger)]"
                aria-hidden="true"
              />
              {t("portfolio.voidTradeButton")}
            </Button>
          </div>
        ) : null}
      </div>
    );
  };

  if (!useVirtual) {
    return (
      <>
        <div
          className="space-y-2.5 sm:hidden"
          data-testid="portfolio-trades-mobile-cards"
        >
          {trades.map(renderTradeCard)}
        </div>
        <div className="hidden overflow-x-auto sm:block">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                <th scope="col" className="py-2 pr-3 font-semibold">{t("portfolio.table.when")}</th>
                <th scope="col" className="py-2 pr-3 font-semibold">{t("portfolio.table.kind")}</th>
                <th scope="col" className="py-2 pr-3 font-semibold">{t("portfolio.table.instrument")}</th>
                <th scope="col" className="py-2 pr-3 font-semibold text-right">{t("portfolio.table.quantityOrRatio")}</th>
                <th scope="col" className="py-2 pr-3 font-semibold text-right">{t("portfolio.table.gross")}</th>
                <th scope="col" className="py-2 pr-3 font-semibold text-right">{t("portfolio.table.fee")}</th>
                <th scope="col" className="py-2 pr-3 font-semibold">{t("portfolio.table.cashState")}</th>
                <th scope="col" className="py-2 font-semibold text-right">{t("portfolio.table.actions")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--tr-border)]">
              {trades.map(renderTradeRow)}
            </tbody>
          </table>
        </div>
      </>
    );
  }

  const virtualItems = rowVirtualizer.getVirtualItems();
  const topPad = virtualItems[0]?.start ?? 0;
  const bottomPad =
    virtualItems.length > 0
      ? rowVirtualizer.getTotalSize() -
        (virtualItems[virtualItems.length - 1]?.end ?? 0)
      : 0;

  return (
    <>
      <div
        className="max-h-[520px] space-y-2.5 overflow-y-auto sm:hidden"
        data-testid="portfolio-trades-mobile-cards"
      >
        {trades.map(renderTradeCard)}
      </div>
      <div
        ref={scrollRef}
        className="hidden max-h-[520px] overflow-auto sm:block"
        data-testid="portfolio-trades-virtual-scroll"
      >
        <table className="w-full border-collapse text-left text-xs">
          <thead className="sticky top-0 z-10 bg-[var(--tr-surface)]">
            <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
              <th scope="col" className="py-2 pr-3 font-semibold">{t("portfolio.table.when")}</th>
              <th scope="col" className="py-2 pr-3 font-semibold">{t("portfolio.table.kind")}</th>
              <th scope="col" className="py-2 pr-3 font-semibold">{t("portfolio.table.instrument")}</th>
              <th scope="col" className="py-2 pr-3 font-semibold text-right">{t("portfolio.table.quantityOrRatio")}</th>
              <th scope="col" className="py-2 pr-3 font-semibold text-right">{t("portfolio.table.gross")}</th>
              <th scope="col" className="py-2 pr-3 font-semibold text-right">{t("portfolio.table.fee")}</th>
              <th scope="col" className="py-2 pr-3 font-semibold">{t("portfolio.table.cashState")}</th>
              <th scope="col" className="py-2 font-semibold text-right">{t("portfolio.table.actions")}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--tr-border)]">
            {topPad > 0 ? (
              <tr aria-hidden="true">
                <td colSpan={8} height={topPad} />
              </tr>
            ) : null}
            {virtualItems.map((vi) => {
              const tr = trades[vi.index];
              return tr ? renderTradeRow(tr) : null;
            })}
            {bottomPad > 0 ? (
              <tr aria-hidden="true">
                <td colSpan={8} height={bottomPad} />
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </>
  );
}
