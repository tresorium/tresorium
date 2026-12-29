export type AnimationFrameCallback = (timestamp: number) => void;

export interface ResizeCoalescer {
  readonly trigger: () => void;
  readonly cancel: () => void;
}

type GlobalWithRaf = typeof globalThis & {
  requestAnimationFrame?: (cb: AnimationFrameCallback) => number;
  cancelAnimationFrame?: (id: number) => void;
  document?: {
    documentElement?: {
      getAttribute(name: string): string | null;
    };
  };
  matchMedia?: (query: string) => { matches: boolean };
};

/**
 * Coalesces bursts of ResizeObserver notifications into a single
 * requestAnimationFrame callback so charts never thrash layout during resize.
 */
export function createRafResizeCoalescer(
  onResize: () => void,
  scheduleFrame: (cb: AnimationFrameCallback) => number = (cb) => {
    const g = globalThis as GlobalWithRaf;
    return typeof g.requestAnimationFrame === "function"
      ? g.requestAnimationFrame(cb)
      : (setTimeout(() => cb(Date.now()), 16) as unknown as number);
  },
  cancelFrame: (id: number) => void = (id) => {
    const g = globalThis as GlobalWithRaf;
    if (typeof g.cancelAnimationFrame === "function") {
      g.cancelAnimationFrame(id);
    } else {
      clearTimeout(id);
    }
  },
): ResizeCoalescer {
  let frameId: number | null = null;
  return {
    trigger() {
      if (frameId !== null) return;
      frameId = scheduleFrame(() => {
        frameId = null;
        onResize();
      });
    },
    cancel() {
      if (frameId !== null) {
        cancelFrame(frameId);
        frameId = null;
      }
    },
  };
}

/**
 * Determines whether canvas chart animations should be disabled for reduced
 * motion accessibility or explicit user motion settings.
 */
export function shouldDisableChartAnimation(
  explicitReducedMotion?: boolean,
): boolean {
  if (explicitReducedMotion !== undefined) {
    return explicitReducedMotion;
  }
  const g = globalThis as GlobalWithRaf;
  const mode = g.document?.documentElement?.getAttribute("data-motion");
  if (mode === "off" || mode === "reduced") {
    return true;
  }
  if (typeof g.matchMedia === "function") {
    return g.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}
