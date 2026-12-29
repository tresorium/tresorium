import { LazyMotion, MotionConfig } from "motion/react";
import * as m from "motion/react-m";
import * as React from "react";
import { getCspNonce, type UiMotionMode } from "./Controls.js";
import { formatMoney } from "./formatMoney.js";
import {
  cancelPendingThemeTransition,
  shouldAnimateMoneyRollup,
  startRouteViewTransition,
  startThemeRevealTransition,
  TR_SPRING,
} from "./motionLogic.js";
import { PRIVACY_MASK_TEXT, useUiPrivacyMask } from "./privacy.js";

export {
  cancelPendingThemeTransition,
  shouldAnimateMoneyRollup,
  startRouteViewTransition,
  startThemeRevealTransition,
  TR_SPRING,
  type UiMotionMode,
};

const loadMotionFeatures = () =>
  import("./motion-features.js").then((mod) => mod.default);

export interface MotionProviderProps {
  readonly motionMode: UiMotionMode;
  readonly children: React.ReactNode;
}

const MotionModeContext = React.createContext<UiMotionMode>("full");

export function useMotionMode(): UiMotionMode {
  return React.useContext(MotionModeContext);
}

export function MotionProvider({
  motionMode,
  children,
}: MotionProviderProps): React.JSX.Element {
  return (
    <MotionModeContext.Provider value={motionMode}>
      <MotionConfig
        nonce={getCspNonce()}
        reducedMotion={motionMode === "full" ? "user" : "always"}
      >
        <LazyMotion features={loadMotionFeatures} strict>
          {children}
        </LazyMotion>
      </MotionConfig>
    </MotionModeContext.Provider>
  );
}

export interface NavActivePillProps {
  readonly layoutId?: string;
  readonly className?: string;
}

export function NavActivePill({
  layoutId = "tr-nav-pill",
  className,
}: NavActivePillProps): React.JSX.Element {
  return (
    <m.span
      layoutId={layoutId}
      transition={TR_SPRING.snappy}
      aria-hidden="true"
      className={className ? `tr-nav-active-pill ${className}` : "tr-nav-active-pill"}
    />
  );
}

export interface AnimatedMoneyProps {
  readonly minor: bigint;
  readonly currency: string;
  readonly locale: string;
  readonly motionMode?: UiMotionMode;
  readonly className?: string;
  readonly privacyMasked?: boolean;
  readonly testId?: string;
}

export function AnimatedMoney({
  minor,
  currency,
  locale,
  motionMode,
  className,
  privacyMasked = false,
  testId,
}: AnimatedMoneyProps): React.JSX.Element {
  const ctxMotionMode = useMotionMode();
  const { masked: ctxPrivacyMasked, hiddenLabel } = useUiPrivacyMask();
  const effectiveMasked = privacyMasked || ctxPrivacyMasked;
  const activeMotionMode = motionMode ?? ctxMotionMode;
  const exactFormatted = React.useMemo(
    () => formatMoney({ minor, currency }, locale),
    [minor, currency, locale],
  );
  const spanRef = React.useRef<HTMLSpanElement | null>(null);
  const prevMinorRef = React.useRef<bigint | null>(null);

  React.useEffect(() => {
    const el = spanRef.current;
    const prevMinor = prevMinorRef.current;
    prevMinorRef.current = minor;

    if (!el) return;
    if (effectiveMasked) {
      el.textContent = PRIVACY_MASK_TEXT;
      el.classList.remove("tr-tabular");
      return;
    }
    if (!shouldAnimateMoneyRollup(prevMinor, minor, activeMotionMode)) {
      el.textContent = exactFormatted;
      return;
    }

    const fromNum = prevMinor !== null ? Number(prevMinor) : 0;
    const toNum = Number(minor);
    const delta = toNum - fromNum;
    const durationMs = 560;
    let rafId = 0;
    let startTs: number | null = null;
    el.classList.add("tr-tabular");

    const step = (ts: number) => {
      if (startTs === null) startTs = ts;
      const t = Math.min(1, (ts - startTs) / durationMs);
      // Cubic ease-out matching [0.22, 1, 0.36, 1] crisp settle
      const eased = 1 - Math.pow(1 - t, 3);
      const currentEl = spanRef.current;
      if (!currentEl) return;
      if (t >= 1) {
        currentEl.textContent = exactFormatted;
        currentEl.classList.remove("tr-tabular");
        return;
      }
      const latest = fromNum + delta * eased;
      currentEl.textContent = formatMoney(
        { minor: BigInt(Math.round(latest)), currency },
        locale,
      );
      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);

    return () => {
      window.cancelAnimationFrame(rafId);
      if (spanRef.current) {
        spanRef.current.textContent = effectiveMasked
          ? PRIVACY_MASK_TEXT
          : exactFormatted;
        spanRef.current.classList.remove("tr-tabular");
      }
    };
  }, [
    minor,
    currency,
    locale,
    exactFormatted,
    activeMotionMode,
    effectiveMasked,
  ]);

  const mergedClass = [className ?? "", "tr-amount"]
    .filter(Boolean)
    .join(" ");

  return (
    <span
      ref={spanRef}
      data-testid={testId}
      data-privacy-amount="true"
      data-privacy-masked={effectiveMasked ? "true" : undefined}
      aria-label={effectiveMasked ? hiddenLabel : exactFormatted}
      className={mergedClass || undefined}
    >
      {effectiveMasked ? PRIVACY_MASK_TEXT : exactFormatted}
    </span>
  );
}

export interface DelayedSkeletonProps {
  readonly delayMs?: number;
  readonly className?: string;
  readonly testId?: string;
}

export function DelayedSkeleton({
  delayMs = 150,
  className = "h-36 w-full",
  testId,
}: DelayedSkeletonProps): React.JSX.Element | null {
  const [visible, setVisible] = React.useState(delayMs <= 0);

  React.useEffect(() => {
    if (delayMs <= 0) {
      setVisible(true);
      return;
    }
    const timer = window.setTimeout(() => {
      setVisible(true);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs]);

  if (!visible) return null;

  return (
    <div
      data-testid={testId}
      aria-hidden="true"
      className={`tr-skeleton rounded-[var(--tr-radius)] ${className}`}
    />
  );
}

const COIN_PARTICLE_CLASSES = [
  "tr-coin-particle tr-coin-p0",
  "tr-coin-particle tr-coin-p1",
  "tr-coin-particle tr-coin-p2",
  "tr-coin-particle tr-coin-p3",
  "tr-coin-particle tr-coin-p4",
  "tr-coin-particle tr-coin-p5",
  "tr-coin-particle tr-coin-p6",
  "tr-coin-particle tr-coin-p7",
  "tr-coin-particle tr-coin-p8",
  "tr-coin-particle tr-coin-p9",
  "tr-coin-particle tr-coin-p10",
  "tr-coin-particle tr-coin-p11",
] as const;

export interface CoinGlintBurstProps {
  readonly active: boolean;
  readonly motionMode?: UiMotionMode;
}

export function CoinGlintBurst({
  active,
  motionMode,
}: CoinGlintBurstProps): React.JSX.Element | null {
  const ctxMotionMode = useMotionMode();
  const effectiveMode = motionMode ?? ctxMotionMode;

  if (!active || effectiveMode !== "full") {
    return null;
  }

  return (
    <span
      aria-hidden="true"
      data-testid="coin-glint-burst"
      className="pointer-events-none absolute inset-0 overflow-visible"
    >
      {COIN_PARTICLE_CLASSES.map((cls) => (
        <span key={cls} className={cls} />
      ))}
    </span>
  );
}
