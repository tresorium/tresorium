export type UiMotionMode = "full" | "reduced" | "off";

export const TR_SPRING = {
  snappy: { type: "spring", stiffness: 520, damping: 38, mass: 0.8 },
  soft: { type: "spring", stiffness: 260, damping: 30 },
  joy: { type: "spring", stiffness: 420, damping: 16 },
} as const;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = -MAX_SAFE_BIGINT;

interface PointerCoordsLike {
  readonly clientX: number;
  readonly clientY: number;
}

interface BrowserWindowLike {
  matchMedia?: (query: string) => { readonly matches: boolean };
}

interface BrowserDocumentLike {
  readonly documentElement: {
    readonly style: {
      setProperty(name: string, value: string): void;
    };
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
  };
  startViewTransition?: (updateCallback: () => void | Promise<void>) => {
    readonly finished: Promise<void>;
    readonly ready?: Promise<void>;
    readonly updateCallbackDone?: Promise<void>;
    readonly skipTransition?: () => void;
  };
}

let themeTransitionSeq = 0;
let activeThemeTransition: { readonly skipTransition?: () => void } | null =
  null;

export function cancelPendingThemeTransition(): void {
  themeTransitionSeq += 1;
  const current = activeThemeTransition;
  activeThemeTransition = null;
  try {
    current?.skipTransition?.();
  } catch {
    // Ignore if already finished or aborted
  }
  const doc = getBrowserDocument();
  doc?.documentElement.removeAttribute("data-theme-transition");
}

function getBrowserWindow(): BrowserWindowLike | undefined {
  return (globalThis as { window?: BrowserWindowLike }).window;
}

function getBrowserDocument(): BrowserDocumentLike | undefined {
  return (globalThis as { document?: BrowserDocumentLike }).document;
}

export function isOsReducedMotionPreferred(): boolean {
  const win = getBrowserWindow();
  if (!win || typeof win.matchMedia !== "function") {
    return false;
  }
  return win.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Pure guard deciding whether numeric roll-up should animate:
 * - Only runs under motionMode === "full" and OS reduced-motion === false.
 * - Skips unchanged values (refetches).
 * - Skips any value exceeding Number.MAX_SAFE_INTEGER so exact BigInt rendering
 *   is never corrupted by IEEE-754 float precision loss.
 */
export function shouldAnimateMoneyRollup(
  prevMinor: bigint | null,
  nextMinor: bigint,
  motionMode: UiMotionMode,
  osReducedMotion: boolean = isOsReducedMotionPreferred(),
): boolean {
  if (motionMode !== "full" || osReducedMotion) return false;
  if (prevMinor !== null && prevMinor === nextMinor) return false;
  if (nextMinor > MAX_SAFE_BIGINT || nextMinor < MIN_SAFE_BIGINT) return false;
  if (
    prevMinor !== null &&
    (prevMinor > MAX_SAFE_BIGINT || prevMinor < MIN_SAFE_BIGINT)
  ) {
    return false;
  }
  return true;
}

/**
 * Circular clip-path View Transition reveal anchored at the clicked swatch / toggle.
 * Falls back cleanly to direct `apply()` when motion is reduced/off or unsupported.
 */
export function startThemeRevealTransition(
  originEvent: PointerCoordsLike | null,
  apply: () => void,
  motionMode: UiMotionMode,
): void {
  cancelPendingThemeTransition();
  const seq = themeTransitionSeq;
  const doc = getBrowserDocument();
  if (
    motionMode !== "full" ||
    isOsReducedMotionPreferred() ||
    !doc ||
    typeof doc.startViewTransition !== "function"
  ) {
    apply();
    return;
  }

  const root = doc.documentElement;
  const x =
    originEvent && Number.isFinite(originEvent.clientX)
      ? `${Math.round(originEvent.clientX)}px`
      : "50%";
  const y =
    originEvent && Number.isFinite(originEvent.clientY)
      ? `${Math.round(originEvent.clientY)}px`
      : "50%";

  root.style.setProperty("--tr-reveal-x", x);
  root.style.setProperty("--tr-reveal-y", y);
  root.setAttribute("data-theme-transition", "reveal");

  try {
    const transition = doc.startViewTransition(() => {
      if (seq !== themeTransitionSeq) {
        return;
      }
      apply();
    });
    activeThemeTransition = transition;
    void transition.ready?.catch(() => undefined);
    void transition.updateCallbackDone?.catch(() => undefined);
    void transition.finished
      .catch(() => undefined)
      .finally(() => {
        if (seq === themeTransitionSeq) {
          activeThemeTransition = null;
          root.removeAttribute("data-theme-transition");
        }
      });
  } catch {
    if (seq === themeTransitionSeq) {
      activeThemeTransition = null;
      root.removeAttribute("data-theme-transition");
      apply();
    }
  }
}

/**
 * Subtle CSS View Transition crossfade for ordinary same-scope route navigation.
 * Keeps chrome pinned via `view-transition-name: tr-chrome-*` rules in tokens.css.
 */
export function startRouteViewTransition(
  apply: () => void,
  motionMode: UiMotionMode,
): void {
  const doc = getBrowserDocument();
  if (
    motionMode !== "full" ||
    isOsReducedMotionPreferred() ||
    !doc ||
    typeof doc.startViewTransition !== "function"
  ) {
    apply();
    return;
  }
  try {
    const transition = doc.startViewTransition(() => {
      apply();
    });
    void transition.ready?.catch(() => undefined);
    void transition.updateCallbackDone?.catch(() => undefined);
    void transition.finished?.catch(() => undefined);
  } catch {
    apply();
  }
}
