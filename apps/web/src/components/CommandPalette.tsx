import type { ModuleKey, View, WorkspaceKind } from "@tresorium/core";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  MoneyAmount,
  type UiColorMode,
  type UiLocaleId,
  type UiNavMode,
} from "@tresorium/ui";
import { Command } from "cmdk";
import {
  AlertTriangle,
  ArrowRight,
  Camera,
  EyeOff,
  Loader2,
  MessageSquareText,
  Moon,
  PlusCircle,
  Search,
  SlidersHorizontal,
  Sun,
  Target,
  Upload,
  Wallet,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { buildCommandDestinations } from "../lib/commandPaletteModel.js";

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly enabledModules: readonly ModuleKey[];
  readonly workspaceKind: WorkspaceKind;
  readonly view: View;
  readonly locale: UiLocaleId;
  readonly colorMode: UiColorMode;
  readonly navMode: UiNavMode;
  readonly privacyMasked?: boolean;
  readonly onNavigate: (path: string) => void;
  readonly onToggleColorMode: () => void;
  readonly onToggleNavMode: () => void;
  readonly onTogglePrivacyMode?: () => void;
  readonly onAskTreso: (query: string) => void;
}

interface QuickAccountItem {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
  readonly balanceMinor?: string | null;
}

interface QuickGoalItem {
  readonly id: string;
  readonly name: string;
}

interface QuickTransactionItem {
  readonly id: string;
  readonly payee?: string | null;
  readonly title?: string | null;
  readonly bookedOn: string;
  readonly amountMinor: string;
  readonly currency: string;
}

export function CommandPalette({
  open,
  onOpenChange,
  enabledModules,
  workspaceKind,
  view,
  locale,
  colorMode,
  navMode,
  privacyMasked = false,
  onNavigate,
  onToggleColorMode,
  onToggleNavMode,
  onTogglePrivacyMode,
  onAskTreso,
}: CommandPaletteProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);
  const [query, setQuery] = React.useState("");
  const [accounts, setAccounts] = React.useState<readonly QuickAccountItem[]>([]);
  const [goals, setGoals] = React.useState<readonly QuickGoalItem[]>([]);
  const [txResults, setTxResults] = React.useState<readonly QuickTransactionItem[]>([]);
  const [txSearchState, setTxSearchState] = React.useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");

  const destinations = React.useMemo(
    () => buildCommandDestinations({ enabledModules, workspaceKind }),
    [enabledModules, workspaceKind],
  );
  const goalsEnabled = enabledModules.includes("goals");
  const receiptsEnabled = enabledModules.includes("receipts_invoices");

  React.useEffect(() => {
    if (!open) {
      setQuery("");
      setTxResults([]);
      setTxSearchState("idle");
      return;
    }
    const controller = new AbortController();
    void (async () => {
      try {
        const accRes = await fetch(
          `/api/v1/accounts?view=${encodeURIComponent(view)}`,
          { credentials: "include", cache: "no-store", signal: controller.signal },
        );
        if (accRes.ok) {
          const data = (await accRes.json()) as { accounts?: QuickAccountItem[] };
          setAccounts((data.accounts ?? []).slice(0, 8));
        }
      } catch {
        // Ignore aborted or failed lookup
      }
      if (goalsEnabled) {
        try {
          const goalRes = await fetch(
            `/api/v1/goals?view=${encodeURIComponent(view)}`,
            { credentials: "include", cache: "no-store", signal: controller.signal },
          );
          if (goalRes.ok) {
            const data = (await goalRes.json()) as { goals?: QuickGoalItem[] };
            setGoals((data.goals ?? []).slice(0, 6));
          }
        } catch {
          // Ignore aborted or failed lookup
        }
      }
    })();
    return () => controller.abort();
  }, [open, view, goalsEnabled]);

  // Debounced server-side transaction search when user types >= 2 chars
  React.useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setTxResults([]);
      setTxSearchState("idle");
      return;
    }
    setTxResults([]);
    setTxSearchState("loading");
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await fetch(
            `/api/v1/transactions?view=${encodeURIComponent(view)}&q=${encodeURIComponent(trimmed)}&limit=6`,
            { credentials: "include", cache: "no-store", signal: controller.signal },
          );
          if (!res.ok) {
            setTxResults([]);
            setTxSearchState("error");
            return;
          }
          const data = (await res.json()) as {
            transactions?: QuickTransactionItem[];
          };
          setTxResults((data.transactions ?? []).slice(0, 6));
          setTxSearchState("ready");
        } catch (err) {
          if (err instanceof DOMException && err.name === "AbortError") {
            return;
          }
          setTxResults([]);
          setTxSearchState("error");
        }
      })();
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, view]);

  const runAndClose = (fn: () => void) => {
    onOpenChange(false);
    fn();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="command-palette-dialog"
        closeLabel={t("common.close")}
        className="tr-cmdk-content"
      >
        <DialogTitle className="sr-only">{t("cmdk.title")}</DialogTitle>
        <DialogDescription className="sr-only">
          {t("cmdk.description")}
        </DialogDescription>

        <Command
          label={t("cmdk.title")}
          className="flex max-h-[75dvh] flex-col"
        >
          <div className="flex items-center gap-2.5 border-b border-[var(--tr-border)] py-3 pl-4 pr-12">
            <Search
              className="h-4 w-4 shrink-0 text-[var(--tr-fg-muted)]"
              aria-hidden="true"
            />
            <Command.Input
              value={query}
              onValueChange={setQuery}
              data-testid="command-palette-input"
              placeholder={t("cmdk.placeholder")}
              className="w-full bg-transparent text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] focus:outline-none"
            />
          </div>

          <Command.List className="max-h-[420px] overflow-y-auto p-2 space-y-2">
            <Command.Empty className="py-6 text-center text-xs tr-muted">
              {t("cmdk.empty")}
            </Command.Empty>

            <Command.Group
              heading={
                <span className="px-2 py-1 text-xs font-medium tr-muted">
                  {t("cmdk.groups.actions")}
                </span>
              }
            >
              <Command.Item
                value={`action-expense ${t("cmdk.actions.addExpense")} wydatek expense`}
                onSelect={() => runAndClose(() => onNavigate("/transactions?kind=expense"))}
                className="tr-cmdk-item"
              >
                <PlusCircle className="h-4 w-4 shrink-0 text-[var(--tr-accent)]" aria-hidden="true" />
                <span>{t("cmdk.actions.addExpense")}</span>
              </Command.Item>
              <Command.Item
                value={`action-income ${t("cmdk.actions.addIncome")} przychod income`}
                onSelect={() => runAndClose(() => onNavigate("/transactions?kind=income"))}
                className="tr-cmdk-item"
              >
                <PlusCircle className="h-4 w-4 shrink-0 text-[var(--tr-positive)]" aria-hidden="true" />
                <span>{t("cmdk.actions.addIncome")}</span>
              </Command.Item>
              <Command.Item
                value={`action-import ${t("cmdk.actions.importStatement")} csv wyciag`}
                onSelect={() => runAndClose(() => onNavigate("/import"))}
                className="tr-cmdk-item"
              >
                <Upload className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{t("cmdk.actions.importStatement")}</span>
              </Command.Item>
              {receiptsEnabled ? (
                <Command.Item
                  value={`action-receipt ${t("cmdk.actions.scanReceipt")} paragon ocr`}
                  onSelect={() => runAndClose(() => onNavigate("/capture"))}
                  className="tr-cmdk-item"
                >
                  <Camera className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t("cmdk.actions.scanReceipt")}</span>
                </Command.Item>
              ) : null}
              <Command.Item
                value={`action-color-mode ${t("cmdk.actions.toggleThemeMode")} dark light ciemny jasny`}
                onSelect={() => runAndClose(onToggleColorMode)}
                className="tr-cmdk-item"
              >
                {colorMode === "dark" ? (
                  <Sun className="h-4 w-4 shrink-0" aria-hidden="true" />
                ) : (
                  <Moon className="h-4 w-4 shrink-0" aria-hidden="true" />
                )}
                <span>{t("cmdk.actions.toggleThemeMode")}</span>
              </Command.Item>
              <Command.Item
                value={`action-nav-mode ${t("cmdk.actions.toggleNavMode")} simple full prosty pelny`}
                onSelect={() => runAndClose(onToggleNavMode)}
                className="tr-cmdk-item"
              >
                <SlidersHorizontal className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  {navMode === "simple"
                    ? t("nav.modeFull")
                    : t("nav.modeSimple")}
                </span>
              </Command.Item>
              {onTogglePrivacyMode ? (
                <Command.Item
                  value={`action-privacy ${t("cmdk.actions.togglePrivacy")} ukryj kwoty mask hide amounts`}
                  onSelect={() => runAndClose(onTogglePrivacyMode)}
                  className="tr-cmdk-item"
                >
                  <EyeOff className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>
                    {privacyMasked
                      ? t("cmdk.actions.showAmounts")
                      : t("cmdk.actions.togglePrivacy")}
                  </span>
                </Command.Item>
              ) : null}
            </Command.Group>

            <Command.Group
              heading={
                <span className="px-2 py-1 text-xs font-medium tr-muted">
                  {t("cmdk.groups.destinations")}
                </span>
              }
            >
              {destinations.map((dest) => {
                const label = t(dest.labelKey);
                return (
                  <Command.Item
                    key={dest.routeId}
                    value={`${label} ${dest.keywords.join(" ")}`}
                    onSelect={() => runAndClose(() => onNavigate(dest.path))}
                    className="tr-cmdk-item"
                  >
                    <ArrowRight className="h-3.5 w-3.5 shrink-0 tr-muted" aria-hidden="true" />
                    <span className="truncate">{label}</span>
                  </Command.Item>
                );
              })}
            </Command.Group>

            {accounts.length > 0 ? (
              <Command.Group
                heading={
                  <span className="px-2 py-1 text-xs font-medium tr-muted">
                    {t("nav.accounts")}
                  </span>
                }
              >
                {accounts.map((acc) => (
                  <Command.Item
                    key={acc.id}
                    value={`account ${acc.name} ${acc.currency}`}
                    onSelect={() =>
                      runAndClose(() =>
                        onNavigate(`/accounts?accountId=${encodeURIComponent(acc.id)}`),
                      )
                    }
                    className="tr-cmdk-item justify-between"
                  >
                    <span className="flex items-center gap-2 truncate">
                      <Wallet className="h-3.5 w-3.5 shrink-0 tr-muted" aria-hidden="true" />
                      <span className="truncate">{acc.name}</span>
                    </span>
                    {acc.balanceMinor ? (
                      <MoneyAmount
                        className="tr-tabular text-xs tr-muted"
                        privacyMasked={privacyMasked}
                        minor={BigInt(acc.balanceMinor)}
                        currency={acc.currency}
                        locale={fmtLocale}
                      />
                    ) : null}
                  </Command.Item>
                ))}
              </Command.Group>
            ) : null}

            {goals.length > 0 ? (
              <Command.Group
                heading={
                  <span className="px-2 py-1 text-xs font-medium tr-muted">
                    {t("nav.goals")}
                  </span>
                }
              >
                {goals.map((g) => (
                  <Command.Item
                    key={g.id}
                    value={`goal ${g.name}`}
                    onSelect={() =>
                      runAndClose(() =>
                        onNavigate(`/goals?goalId=${encodeURIComponent(g.id)}`),
                      )
                    }
                    className="tr-cmdk-item"
                  >
                    <Target className="h-3.5 w-3.5 shrink-0 tr-muted" aria-hidden="true" />
                    <span className="truncate">{g.name}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            ) : null}

            {txSearchState === "loading" ? (
              <div
                role="status"
                aria-live="polite"
                data-testid="cmdk-tx-search-loading"
                className="flex items-center gap-2 px-3 py-2 text-xs tr-muted"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                <span>{t("cmdk.txSearching")}</span>
              </div>
            ) : txSearchState === "error" ? (
              <div
                role="alert"
                data-testid="cmdk-tx-search-error"
                className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/35 bg-[var(--tr-danger-soft)] px-3 py-2 text-xs text-[var(--tr-danger-fg)]"
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t("cmdk.txSearchError")}</span>
              </div>
            ) : txResults.length > 0 ? (
              <Command.Group
                heading={
                  <span className="px-2 py-1 text-xs font-medium tr-muted">
                    {t("cmdk.groups.transactions")}
                  </span>
                }
              >
                {txResults.map((tx) => (
                  <Command.Item
                    key={tx.id}
                    data-testid={`cmdk-tx-result-${tx.id}`}
                    value={`tx ${tx.payee ?? ""} ${tx.title ?? ""} ${tx.bookedOn} ${query}`}
                    onSelect={() =>
                      runAndClose(() =>
                        onNavigate(
                          `/transactions?q=${encodeURIComponent(query.trim())}&txId=${encodeURIComponent(tx.id)}`,
                        ),
                      )
                    }
                    className="tr-cmdk-item justify-between"
                  >
                    <span className="truncate">
                      {tx.payee || tx.title || t("pickers.transactionUntitled")}{" "}
                      <span className="tr-muted text-xs">{tx.bookedOn}</span>
                    </span>
                    <MoneyAmount
                      className="tr-tabular text-xs font-semibold"
                      privacyMasked={privacyMasked}
                      minor={BigInt(tx.amountMinor)}
                      currency={tx.currency}
                      locale={fmtLocale}
                    />
                  </Command.Item>
                ))}
              </Command.Group>
            ) : txSearchState === "ready" && query.trim().length >= 2 ? (
              <div
                role="status"
                aria-live="polite"
                data-testid="cmdk-tx-search-empty"
                className="px-3 py-2 text-xs tr-muted"
              >
                {t("cmdk.txSearchEmpty", { query: query.trim() })}
              </div>
            ) : null}

            <Command.Separator className="my-1 h-px bg-[var(--tr-border)]" />

            <Command.Item
              forceMount
              value={`treso ask ${query}`}
              data-testid="cmdk-ask-treso"
              onSelect={() => runAndClose(() => onAskTreso(query.trim()))}
              className="tr-cmdk-item font-semibold text-[var(--tr-accent-soft-fg)]"
            >
              <MessageSquareText className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="truncate">
                {query.trim().length > 0
                  ? t("cmdk.askTresoWithQuery", { query: query.trim() })
                  : t("cmdk.askTreso")}
              </span>
            </Command.Item>
          </Command.List>

          <div className="flex items-center justify-between border-t border-[var(--tr-border)] bg-[var(--tr-surface-2)]/70 px-4 py-2 text-xs tr-muted">
            <span>{t("cmdk.footerHints")}</span>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
