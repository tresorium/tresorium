import { HelpCircle } from "lucide-react";
import type * as React from "react";
import { useTranslation } from "react-i18next";
import {
  type TresoGuideTarget,
  useOpenTresoGuide,
} from "../context/TresoContext.js";

export interface ContextHelpButtonProps {
  readonly target: TresoGuideTarget;
  readonly label?: string;
  readonly testId?: string;
  readonly className?: string;
}

/**
 * Subtle, non-intrusive `?` / "Jak to działa?" trigger placed in complex screen
 * headers & sub-tabs. Calls `openTresoGuide(target)` directly without submitting
 * forms, navigating away, or losing any unsaved field state.
 *
 * Ergonomics: >= 44px touch target on mobile, compact inline pill on desktop.
 */
export function ContextHelpButton({
  target,
  label,
  testId,
  className = "",
}: ContextHelpButtonProps): React.JSX.Element {
  const { t } = useTranslation();
  const openTresoGuide = useOpenTresoGuide();
  const resolvedLabel = label ?? t("tresoGuide.howItWorksButton");

  return (
    <button
      type="button"
      onClick={() => openTresoGuide(target)}
      data-testid={testId ?? "treso-context-help-btn"}
      aria-label={resolvedLabel}
      className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-1 text-xs font-medium text-[var(--tr-fg-muted)] transition hover:border-[var(--tr-accent)] hover:text-[var(--tr-fg)] md:min-h-[32px] md:px-2.5 ${className}`}
    >
      <HelpCircle
        className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]"
        aria-hidden="true"
      />
      <span>{resolvedLabel}</span>
    </button>
  );
}
