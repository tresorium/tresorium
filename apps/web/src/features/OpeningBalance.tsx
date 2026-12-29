import {
  currencyScale,
  formatMinorDecimal,
  MoneyOverflowError,
  minor,
} from "@tresorium/core";
import {
  Badge,
  Button,
  formatMoney,
  Switch,
  type UiLocaleId,
} from "@tresorium/ui";
import { AlertTriangle, Calculator, CheckCircle2, HelpCircle } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";

export type OpeningPathChoice = "keep" | "before" | "after" | "on" | "unknown";

export type OpeningAnchorPayload =
  | {
      readonly kind: "before" | "after" | "on";
      readonly day: string;
      readonly minor: string;
    }
  | {
      readonly kind: "unknown";
    };

export interface ImportOpeningPreviewData {
  readonly accountRevision: string;
  readonly currency: string;
  readonly mode:
    | "keep"
    | "rebase_backward"
    | "before"
    | "after"
    | "on"
    | "unknown";
  readonly current: {
    readonly state: "known" | "unknown";
    readonly on: string;
    readonly minor: string | null;
  };
  readonly proposed: {
    readonly state: "known" | "unknown";
    readonly on: string;
    readonly minor: string | null;
  };
  readonly firstEntryDay: string | null;
  readonly lastEntryDay: string | null;
  readonly anchorDay: string | null;
  readonly equation: {
    readonly currency: string;
    readonly anchorMinor: string | null;
    readonly existingPostedMinor: string;
    readonly newImportMinor: string;
    readonly deltaMinor: string;
    readonly openingMinor: string | null;
  };
  readonly changed: boolean;
  readonly requiresAcceptance: boolean;
}

export interface OpeningBalanceProps {
  readonly context: "import" | "account";
  readonly currency: string;
  readonly locale: UiLocaleId;
  readonly preview: ImportOpeningPreviewData | null;
  readonly allowKeep?: boolean;
  readonly busy?: boolean;
  readonly isDirty?: boolean;
  readonly accepted?: boolean;
  readonly onAcceptedChange?: (accepted: boolean) => void;
  readonly onDirtyChange?: () => void;
  readonly onApplyAnchor: (anchor: OpeningAnchorPayload | undefined) => void | Promise<void>;
  readonly defaultFirstDay?: string;
  readonly defaultLastDay?: string;
  readonly defaultInitialMinor?: string | null;
  readonly initialChoice?: OpeningPathChoice;
  readonly externalError?: string | null;
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

function formatSafeMoney(
  minorStr: string | null,
  currency: string,
  fmtLocale: string,
): string {
  if (minorStr === null) return "—";
  try {
    return formatMoney({ minor: BigInt(minorStr), currency }, fmtLocale);
  } catch {
    return `${minorStr} ${currency}`;
  }
}

function formatSubtractedDelta(
  deltaMinorStr: string,
  currency: string,
  fmtLocale: string,
): string {
  try {
    const delta = BigInt(deltaMinorStr);
    if (delta < 0n) {
      return `+ ${formatSafeMoney((-delta).toString(10), currency, fmtLocale)}`;
    }
    if (delta > 0n) {
      return `− ${formatSafeMoney(delta.toString(10), currency, fmtLocale)}`;
    }
    return formatSafeMoney("0", currency, fmtLocale);
  } catch {
    return `${deltaMinorStr} ${currency}`;
  }
}

export function OpeningBalance({
  context,
  currency,
  locale,
  preview,
  allowKeep = true,
  busy = false,
  isDirty = false,
  accepted = false,
  onAcceptedChange,
  onDirtyChange,
  onApplyAnchor,
  defaultFirstDay,
  defaultLastDay,
  defaultInitialMinor,
  initialChoice,
  externalError = null,
}: OpeningBalanceProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);
  const scale = React.useMemo(() => {
    try {
      return currencyScale(currency);
    } catch {
      return 2;
    }
  }, [currency]);

  const fallbackFirstDay =
    preview?.firstEntryDay ??
    defaultFirstDay ??
    preview?.current.on ??
    new Date().toISOString().slice(0, 10);
  const fallbackLastDay =
    preview?.lastEntryDay ??
    defaultLastDay ??
    fallbackFirstDay;

  const [choice, setChoice] = React.useState<OpeningPathChoice>(() => {
    if (initialChoice) return initialChoice;
    if (allowKeep) return "keep";
    return "before";
  });

  const [amountText, setAmountText] = React.useState<string>(() => {
    if (defaultInitialMinor !== undefined && defaultInitialMinor !== null) {
      try {
        return formatMinorDecimal(BigInt(defaultInitialMinor), currency);
      } catch {
        return formatMinorDecimal(0n, currency);
      }
    }
    try {
      return formatMinorDecimal(0n, currency);
    } catch {
      return "0.00";
    }
  });

  const [anchorDay, setAnchorDay] = React.useState<string>(fallbackFirstDay);
  const [localError, setLocalError] = React.useState<string | null>(null);

  const handleSelectChoice = (next: OpeningPathChoice) => {
    setChoice(next);
    setLocalError(null);
    if (next === "before") {
      setAnchorDay(fallbackFirstDay);
      onDirtyChange?.();
    } else if (next === "after" || next === "on") {
      setAnchorDay(fallbackLastDay);
      onDirtyChange?.();
    } else if (next === "keep") {
      void onApplyAnchor(undefined);
    } else if (next === "unknown") {
      void onApplyAnchor({ kind: "unknown" });
    }
  };

  const handleRecalculate = () => {
    setLocalError(null);
    if (choice === "keep") {
      void onApplyAnchor(undefined);
      return;
    }
    if (choice === "unknown") {
      void onApplyAnchor({ kind: "unknown" });
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(anchorDay)) {
      onDirtyChange?.();
      setLocalError(t("day0.opening.errors.dateRequired"));
      return;
    }
    let parsedMinor: bigint;
    try {
      parsedMinor = minor(amountText, currency);
    } catch (err) {
      onDirtyChange?.();
      if (err instanceof MoneyOverflowError) {
        setLocalError(t("day0.opening.errors.overflow"));
      } else {
        setLocalError(
          t("day0.opening.errors.invalidAmount", { currency, scale }),
        );
      }
      return;
    }
    void onApplyAnchor({
      kind: choice,
      day: anchorDay,
      minor: parsedMinor.toString(10),
    });
  };

  const pathOptions: ReadonlyArray<{
    readonly value: OpeningPathChoice;
    readonly label: string;
    readonly hint: string;
  }> = [
    ...(allowKeep
      ? [
          {
            value: "keep" as const,
            label: t("day0.opening.paths.keep"),
            hint: t("day0.opening.paths.keepHint"),
          },
        ]
      : []),
    {
      value: "before",
      label: t("day0.opening.paths.before"),
      hint: t("day0.opening.paths.beforeHint", { day: fallbackFirstDay }),
    },
    {
      value: "after",
      label: t("day0.opening.paths.after"),
      hint: t("day0.opening.paths.afterHint", { day: fallbackLastDay }),
    },
    {
      value: "on",
      label: t("day0.opening.paths.on"),
      hint: t("day0.opening.paths.onHint"),
    },
    {
      value: "unknown",
      label: t("day0.opening.paths.unknown"),
      hint: t("day0.opening.paths.unknownHint"),
    },
  ];

  const needsInputs = choice === "before" || choice === "after" || choice === "on";
  const displayedError = localError ?? externalError;
  const radioGroupName = React.useId();

  return (
    <section
      data-testid={`opening-balance-${context}`}
      className="space-y-4 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Calculator
              className="h-4 w-4 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h3 className="text-sm font-bold text-[var(--tr-fg)]">
              {t("day0.opening.title")}
            </h3>
            <Badge variant="outline" className="tr-mono text-[11px]">
              {currency}
            </Badge>
          </div>
          <p className="tr-muted text-xs">
            {context === "import"
              ? t("day0.opening.description", { currency })
              : t("day0.opening.accountDescription")}
          </p>
        </div>
        {!isDirty && preview?.proposed.state === "unknown" ? (
          <Badge variant="warn" data-testid="opening-unknown-badge">
            <HelpCircle className="mr-1 h-3 w-3" aria-hidden="true" />
            {t("day0.opening.unknownBadge")}
          </Badge>
        ) : null}
      </div>

      {displayedError ? (
        <div
          role="alert"
          data-testid="opening-balance-error"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs font-medium text-[var(--tr-danger-fg)]"
        >
          {displayedError}
        </div>
      ) : null}

      <fieldset className="space-y-2">
        <legend className="text-xs font-semibold text-[var(--tr-fg)]">
          {t("day0.opening.pathsLegend")}
        </legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {pathOptions.map((opt) => {
            const selected = choice === opt.value;
            return (
              <label
                key={opt.value}
                data-testid={`opening-path-${opt.value}`}
                className={`flex cursor-pointer items-start gap-2.5 rounded-[var(--tr-radius-sm)] border p-2.5 text-xs transition ${
                  selected
                    ? "border-[var(--tr-accent)] bg-[var(--tr-surface)]"
                    : "border-[var(--tr-border)] bg-[var(--tr-surface)]/70 hover:border-[var(--tr-border-strong)]"
                }`}
              >
                <input
                  type="radio"
                  name={radioGroupName}
                  value={opt.value}
                  checked={selected}
                  disabled={busy}
                  onChange={() => handleSelectChoice(opt.value)}
                  className="mt-0.5 h-4 w-4 accent-[var(--tr-accent)]"
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-semibold text-[var(--tr-fg)]">
                    {opt.label}
                  </span>
                  <span className="tr-muted block text-[11px] leading-snug">
                    {opt.hint}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>

      {needsInputs ? (
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label
              htmlFor={`${radioGroupName}-amount`}
              className="block text-xs font-semibold"
            >
              {t("day0.opening.amountLabel", { currency })}
            </label>
            <input
              id={`${radioGroupName}-amount`}
              type="text"
              inputMode="decimal"
              value={amountText}
              disabled={busy}
              onChange={(e) => {
                setAmountText(e.target.value);
                setLocalError(null);
                onDirtyChange?.();
              }}
              data-testid="opening-anchor-amount"
              className={`${INPUT_CLASS} tr-mono`}
            />
            <p className="tr-muted text-[11px]">
              {t("day0.opening.amountHint", { scale, currency })}
            </p>
          </div>

          <div className="space-y-1">
            <label
              htmlFor={`${radioGroupName}-day`}
              className="block text-xs font-semibold"
            >
              {t("day0.opening.dayLabel")}
            </label>
            <input
              id={`${radioGroupName}-day`}
              type="date"
              value={anchorDay}
              disabled={busy}
              onChange={(e) => {
                setAnchorDay(e.target.value);
                setLocalError(null);
                onDirtyChange?.();
              }}
              data-testid="opening-anchor-day"
              className={`${INPUT_CLASS} tr-mono`}
            />
          </div>

          <div className="flex items-end">
            <Button
              type="button"
              variant={isDirty ? "primary" : "secondary"}
              size="md"
              disabled={busy}
              onClick={handleRecalculate}
              data-testid="opening-recalculate-button"
              className="w-full"
            >
              {busy
                ? t("day0.opening.recalculating")
                : t("day0.opening.recalculateButton")}
            </Button>
          </div>
        </div>
      ) : null}

      {preview && !isDirty ? (
        <div
          data-testid="opening-equation-panel"
          className="space-y-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-[var(--tr-fg)]">
              {t("day0.opening.equationTitle", {
                currency: preview.equation.currency,
              })}
            </span>
            {!preview.changed ? (
              <Badge variant="default" className="text-[11px]">
                <CheckCircle2 className="mr-1 h-3 w-3" aria-hidden="true" />
                {t("day0.opening.equationUnchanged")}
              </Badge>
            ) : null}
          </div>

          {preview.mode === "rebase_backward" ? (
            <div className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-2.5 py-2 text-[11px] text-[var(--tr-fg)]">
              <AlertTriangle
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--tr-warn)]"
                aria-hidden="true"
              />
              <span>
                {t("day0.opening.equationRebaseNotice", {
                  from: preview.current.on,
                  to: preview.proposed.on,
                })}
              </span>
            </div>
          ) : null}

          <dl className="space-y-1.5">
            {preview.equation.anchorMinor !== null && preview.anchorDay ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <dt className="tr-muted">
                  {t("day0.opening.equationAnchor", {
                    day: preview.anchorDay,
                  })}
                </dt>
                <dd className="tr-mono tr-tabular font-semibold">
                  {formatSafeMoney(
                    preview.equation.anchorMinor,
                    preview.equation.currency,
                    fmtLocale,
                  )}
                </dd>
              </div>
            ) : null}

            {preview.mode !== "keep" &&
            preview.mode !== "before" &&
            preview.mode !== "unknown" ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <dt className="tr-muted">
                    {t("day0.opening.equationExistingPosted")}
                  </dt>
                  <dd className="tr-mono tr-tabular">
                    {formatSafeMoney(
                      preview.equation.existingPostedMinor,
                      preview.equation.currency,
                      fmtLocale,
                    )}
                  </dd>
                </div>
                {context === "import" ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="tr-muted">
                      {t("day0.opening.equationNewImport")}
                    </dt>
                    <dd className="tr-mono tr-tabular">
                      {formatSafeMoney(
                        preview.equation.newImportMinor,
                        preview.equation.currency,
                        fmtLocale,
                      )}
                    </dd>
                  </div>
                ) : null}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <dt className="tr-muted">
                    {t("day0.opening.equationTotalDelta")}
                  </dt>
                  <dd className="tr-mono tr-tabular">
                    {formatSubtractedDelta(
                      preview.equation.deltaMinor,
                      preview.equation.currency,
                      fmtLocale,
                    )}
                  </dd>
                </div>
              </>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tr-border)] pt-2">
              <dt className="font-semibold text-[var(--tr-fg)]">
                {t("day0.opening.equationResult", {
                  day: preview.proposed.on,
                })}
              </dt>
              <dd
                data-testid="opening-equation-result"
                className="tr-mono tr-tabular font-bold text-[var(--tr-fg)]"
              >
                {preview.proposed.state === "unknown"
                  ? t("day0.opening.unknownResultLabel")
                  : formatSafeMoney(
                      preview.equation.openingMinor,
                      preview.equation.currency,
                      fmtLocale,
                    )}
              </dd>
            </div>
          </dl>

          {context === "import" &&
          preview.requiresAcceptance &&
          onAcceptedChange ? (
            <div className="flex items-start gap-2.5 border-t border-[var(--tr-border)] pt-2.5">
              <Switch
                id={`${radioGroupName}-accept`}
                checked={accepted}
                onCheckedChange={onAcceptedChange}
                data-testid="opening-accept-switch"
              />
              <label
                htmlFor={`${radioGroupName}-accept`}
                className="cursor-pointer text-xs font-medium text-[var(--tr-fg)]"
              >
                {preview.proposed.state === "unknown"
                  ? t("day0.opening.acceptUnknownLabel", {
                      day: preview.proposed.on,
                    })
                  : t("day0.opening.acceptLabel", {
                      amount: formatSafeMoney(
                        preview.proposed.minor,
                        preview.currency,
                        fmtLocale,
                      ),
                      day: preview.proposed.on,
                    })}
              </label>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
