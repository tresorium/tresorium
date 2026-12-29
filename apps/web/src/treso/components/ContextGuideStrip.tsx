import { ArrowRight, BookOpen, ChevronDown, ChevronUp } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import type { TresoTip } from "../selectTips.js";

export interface ContextGuideStripProps {
  readonly topTip: TresoTip | null;
  readonly onOpenGuideTopic: (tipId: string) => void;
}

/**
 * Compact 1–2 line contextual guide bar displayed at the top of `TresoDrawer`
 * while on the Actions (`workbench`) or AI Chat (`chat`) tabs, allowing 1-click
 * access to the highest-ranked guide for the current screen & sub-tab.
 *
 * Strictly zero network requests, zero inline styles, zero web storage.
 */
export function ContextGuideStrip({
  topTip,
  onOpenGuideTopic,
}: ContextGuideStripProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = React.useState(false);

  if (!topTip) {
    return null;
  }

  if (collapsed) {
    return (
      <div
        data-testid="treso-context-guide-strip"
        data-collapsed="true"
        className="flex items-center justify-between gap-2 border-b border-[var(--tr-border)] bg-[var(--tr-surface-2)]/70 px-4 py-1.5 text-[11px]"
      >
        <button
          type="button"
          data-testid="treso-context-guide-toggle"
          aria-expanded={false}
          onClick={() => setCollapsed(false)}
          className="inline-flex min-h-[44px] min-w-0 items-center gap-1.5 font-medium text-[var(--tr-fg-muted)] transition hover:text-[var(--tr-fg)] md:min-h-[28px]"
        >
          <BookOpen className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]" aria-hidden="true" />
          <span className="truncate">{t("tresoGuide.expandStrip")}</span>
          <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="treso-context-guide-strip"
      data-collapsed="false"
      data-tip-id={topTip.id}
      className="flex items-center justify-between gap-2 border-b border-[var(--tr-border)] bg-[var(--tr-accent-soft)]/35 px-4 py-2 text-xs"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <BookOpen
          className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent-soft-fg)]"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <span className="block text-[10px] font-semibold uppercase tracking-wide text-[var(--tr-accent-soft-fg)]">
            {t("tresoGuide.stripHeading")}
          </span>
          <span className="block truncate font-medium text-[var(--tr-fg)]">
            {topTip.title}
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          data-testid="treso-context-guide-open-btn"
          onClick={() => onOpenGuideTopic(topTip.id)}
          className="inline-flex min-h-[44px] items-center gap-1 rounded-full border border-[var(--tr-accent)]/40 bg-[var(--tr-surface)] px-3 py-1 text-xs font-semibold text-[var(--tr-accent-soft-fg)] transition hover:border-[var(--tr-accent)] md:min-h-[28px] md:px-2.5 md:py-0.5 md:text-[11px]"
        >
          <span>{t("tresoGuide.openTopic")}</span>
          <ArrowRight className="h-3 w-3" aria-hidden="true" />
        </button>
        <button
          type="button"
          data-testid="treso-context-guide-toggle"
          aria-expanded={true}
          aria-label={t("tresoGuide.collapseStrip")}
          onClick={() => setCollapsed(true)}
          className="inline-flex h-[44px] w-[44px] items-center justify-center rounded-[var(--tr-radius-xs)] text-[var(--tr-fg-muted)] transition hover:bg-[var(--tr-surface)] hover:text-[var(--tr-fg)] md:h-7 md:w-7"
        >
          <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
