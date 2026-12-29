import type { ECharts } from "echarts/core";
import * as React from "react";
import {
  type AnimationFrameCallback,
  createRafResizeCoalescer,
  type ResizeCoalescer,
  shouldDisableChartAnimation,
} from "./chartsCore.js";

export {
  type AnimationFrameCallback,
  createRafResizeCoalescer,
  type ResizeCoalescer,
  shouldDisableChartAnimation,
};

export function useThemeRevision(): number {
  const [revision, setRevision] = React.useState(0);
  React.useEffect(() => {
    if (
      typeof document === "undefined" ||
      typeof MutationObserver === "undefined"
    ) {
      return;
    }
    const observer = new MutationObserver(() => {
      setRevision((v) => v + 1);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-color-mode", "data-motion"],
    });
    return () => observer.disconnect();
  }, []);
  return revision;
}

/**
 * Observes container visibility so below-the-fold charts defer canvas setup
 * until entering (or approaching) the viewport.
 */
export function useChartVisible(
  containerRef: React.RefObject<HTMLDivElement | null>,
): boolean {
  const [visible, setVisible] = React.useState(
    () => typeof IntersectionObserver === "undefined",
  );

  React.useEffect(() => {
    if (visible) return;
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [containerRef, visible]);

  return visible;
}

/**
 * Attaches an ECharts instance once per container with rAF-coalesced resizing
 * and clean disposal on unmount.
 */
export function useManagedEChart(
  containerRef: React.RefObject<HTMLDivElement | null>,
  createInstance: (el: HTMLDivElement) => ECharts,
  enabled = true,
): ECharts | null {
  const [chart, setChart] = React.useState<ECharts | null>(null);

  React.useEffect(() => {
    if (!enabled) return;
    const el = containerRef.current;
    if (!el) return;
    const instance = createInstance(el);
    setChart(instance);

    const coalescer = createRafResizeCoalescer(() => {
      instance.resize();
    });
    const resizeObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            coalescer.trigger();
          })
        : null;
    resizeObserver?.observe(el);

    return () => {
      coalescer.cancel();
      resizeObserver?.disconnect();
      instance.dispose();
      setChart(null);
    };
  }, [containerRef, createInstance, enabled]);

  return chart;
}
