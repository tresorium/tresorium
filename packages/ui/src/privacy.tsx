import * as React from "react";
import { formatMoney } from "./formatMoney.js";

export const PRIVACY_MASK_TEXT = "••••••";

export interface UiPrivacyMaskValue {
  readonly masked: boolean;
  readonly hiddenLabel: string;
}

const UiPrivacyContext = React.createContext<UiPrivacyMaskValue>({
  masked: false,
  hiddenLabel: "Amount hidden",
});

/**
 * In-memory UI privacy mask bridge for `@tresorium/ui` primitives (`MoneyAmount`,
 * `AnimatedMoney`). Strictly ephemeral — never reads or writes web storage.
 */
export function UiPrivacyProvider({
  masked,
  hiddenLabel = "Amount hidden",
  children,
}: {
  readonly masked: boolean;
  readonly hiddenLabel?: string;
  readonly children: React.ReactNode;
}): React.JSX.Element {
  const value = React.useMemo<UiPrivacyMaskValue>(
    () => ({ masked, hiddenLabel }),
    [masked, hiddenLabel],
  );
  return (
    <UiPrivacyContext.Provider value={value}>
      {children}
    </UiPrivacyContext.Provider>
  );
}

export function useUiPrivacyMask(): UiPrivacyMaskValue {
  return React.useContext(UiPrivacyContext);
}

export interface MoneyAmountProps {
  readonly children?: React.ReactNode;
  readonly minor?: bigint;
  readonly currency?: string;
  readonly locale?: string;
  readonly prefix?: string;
  readonly suffix?: string;
  readonly className?: string;
  readonly testId?: string;
  readonly as?: "span" | "p" | "div" | "dd";
  readonly privacyMasked?: boolean;
}

/**
 * Consistent privacy-aware monetary display primitive.
 * When Privacy Mode is active, replaces DOM text with a uniform mask (`••••••`)
 * and sets a localized `aria-label` so neither visual inspection nor assistive
 * technology exposes the real amount or digit length.
 */
export function MoneyAmount({
  children,
  minor,
  currency,
  locale,
  prefix = "",
  suffix = "",
  className,
  testId,
  as = "span",
  privacyMasked,
}: MoneyAmountProps): React.JSX.Element {
  const { masked: ctxMasked, hiddenLabel } = useUiPrivacyMask();
  const effectiveMasked = privacyMasked ?? ctxMasked;

  const content = React.useMemo<React.ReactNode>(() => {
    if (effectiveMasked) {
      return PRIVACY_MASK_TEXT;
    }
    if (children !== undefined) {
      return children;
    }
    if (minor !== undefined && currency && locale) {
      return `${prefix}${formatMoney({ minor, currency }, locale)}${suffix}`;
    }
    return "";
  }, [effectiveMasked, children, minor, currency, locale, prefix, suffix]);

  const mergedClass = ["tr-amount", className ?? ""].filter(Boolean).join(" ");
  const Tag = as;

  return (
    <Tag
      data-testid={testId}
      data-privacy-amount="true"
      data-privacy-masked={effectiveMasked ? "true" : undefined}
      aria-label={effectiveMasked ? hiddenLabel : undefined}
      className={mergedClass}
    >
      {content}
    </Tag>
  );
}
