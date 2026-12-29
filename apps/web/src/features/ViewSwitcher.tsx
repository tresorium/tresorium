import type { View, WorkspaceKind } from "@tresorium/core";
import { Briefcase, Layers, Lock, Users } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";

export const VIEW_SWITCHER_OPTIONS: readonly View[] = ["mine", "ours", "all"];

export interface ViewSwitcherProps {
  readonly value: View;
  readonly onChange: (nextView: View) => void;
  readonly disabled?: boolean;
  readonly compact?: boolean;
  readonly ariaLabel?: string;
  readonly testIdPrefix?: string;
  readonly className?: string;
  readonly workspaceKind?: WorkspaceKind;
}

function ViewOptionIcon({
  option,
  active,
  compact,
}: {
  readonly option: View;
  readonly active: boolean;
  readonly compact: boolean;
}): React.JSX.Element {
  const visibilityClass = compact ? "hidden sm:inline-block" : "";
  const iconClass = active
    ? `h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)] ${visibilityClass}`.trim()
    : `h-3.5 w-3.5 shrink-0 opacity-75 ${visibilityClass}`.trim();

  if (option === "mine") {
    return <Lock className={iconClass} aria-hidden="true" />;
  }
  if (option === "ours") {
    return <Users className={iconClass} aria-hidden="true" />;
  }
  return <Layers className={iconClass} aria-hidden="true" />;
}

/**
 * Accessible segmented scope switcher (`mine` / `ours` / `all`).
 *
 * Uses WAI-ARIA `radiogroup` / `radio` semantics with roving `tabIndex` and
 * arrow-key navigation. Never uses inline `style=` attributes (0 CSP issues).
 */
export function ViewSwitcher({
  value,
  onChange,
  disabled = false,
  compact = false,
  ariaLabel,
  testIdPrefix = "view-switcher",
  className = "",
  workspaceKind,
}: ViewSwitcherProps): React.JSX.Element {
  const { t } = useTranslation();
  const buttonRefs = React.useRef<Record<View, HTMLButtonElement | null>>({
    mine: null,
    ours: null,
    all: null,
  });

  const selectAndFocus = React.useCallback(
    (nextView: View) => {
      if (disabled) return;
      if (nextView !== value) {
        onChange(nextView);
      }
      buttonRefs.current[nextView]?.focus();
    },
    [disabled, onChange, value],
  );

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
      if (disabled) return;
      const count = VIEW_SWITCHER_OPTIONS.length;
      let nextIndex: number | null = null;

      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        nextIndex = (index + 1) % count;
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        nextIndex = (index - 1 + count) % count;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = count - 1;
      }

      if (nextIndex !== null) {
        event.preventDefault();
        const nextOption = VIEW_SWITCHER_OPTIONS[nextIndex];
        if (nextOption) {
          selectAndFocus(nextOption);
        }
      }
    },
    [disabled, selectAndFocus],
  );

  const resolvedAriaLabel = ariaLabel ?? t("viewSwitcher.label");

  if (workspaceKind === "business") {
    return (
      <div className="inline-flex max-w-full shrink-0 items-center gap-1.5">
        <span
          data-testid={`${testIdPrefix}-business-badge`}
          className="inline-flex items-center gap-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface)] px-2.5 py-1.5 text-xs font-semibold text-[var(--tr-fg)]"
        >
          <Briefcase className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]" aria-hidden="true" />
          <span>{t("onboarding.workspaceKinds.business")}</span>
        </span>
      </div>
    );
  }

  return (
    <div className="inline-flex max-w-full shrink-0 items-center gap-1.5">
      <div
        role="radiogroup"
        aria-label={resolvedAriaLabel}
        aria-disabled={disabled || undefined}
        data-testid={testIdPrefix}
        data-active-view={value}
        className={`inline-flex max-w-full shrink-0 items-center rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-0.5 ${
          disabled ? "opacity-60" : ""
        } ${className}`.trim()}
      >
        {VIEW_SWITCHER_OPTIONS.map((option, index) => {
          const isActive = value === option;
          const label = t(`viewSwitcher.${option}`);
          const hint = t(
            option === "mine"
              ? "viewSwitcher.hintMine"
              : option === "ours"
                ? "viewSwitcher.hintOurs"
                : "viewSwitcher.hintAll",
          );

          return (
            <button
              key={option}
              ref={(el) => {
                buttonRefs.current[option] = el;
              }}
              type="button"
              role="radio"
              aria-checked={isActive}
              tabIndex={disabled ? -1 : isActive ? 0 : -1}
              disabled={disabled}
              title={hint}
              data-testid={`${testIdPrefix}-${option}`}
              onClick={() => {
                if (!disabled && option !== value) {
                  onChange(option);
                }
              }}
              onKeyDown={(event) => handleKeyDown(event, index)}
              className={`inline-flex min-h-[44px] items-center justify-center gap-1 whitespace-nowrap rounded-[calc(var(--tr-radius-sm)-2px)] font-semibold transition focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--tr-accent)] sm:min-h-[34px] sm:gap-1.5 ${
                compact
                  ? "min-w-[44px] px-2 py-1.5 text-xs sm:min-w-0 sm:px-2.5 sm:py-1"
                  : "min-w-[44px] px-3 py-1.5 text-xs"
              } ${
                isActive
                  ? "bg-[var(--tr-surface)] text-[var(--tr-fg)] shadow-xs ring-1 ring-[var(--tr-border)]"
                  : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
              }`}
            >
              <ViewOptionIcon option={option} active={isActive} compact={compact} />
              <span>{label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
