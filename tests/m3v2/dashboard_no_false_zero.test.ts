import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  type AnimationFrameCallback,
  createRafResizeCoalescer,
  shouldDisableChartAnimation,
} from "../../apps/web/src/lib/chartsCore.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("Task 4: Dashboard Summary Wiring, Zero False-Zero Balances, Chart Lifecycle & Virtualization", () => {
  it("Dashboard uses /api/v1/dashboard/summary via TanStack Query and never renders false zeroMoney during loading or error", () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Dashboard.tsx"),
      "utf8",
    );

    expect(src).toContain("/api/v1/dashboard/summary");
    expect(src).toContain("useQuery");
    expect(src).not.toMatch(/status === "loading" && !reportData\s*\?\s*zeroMoney/);
    expect(src).toContain("dashboard-net-worth-skeleton");
    expect(src).toContain("dashboard-net-worth-error");
  });

  it("DataHealthInlineCard uses lightweight /api/v1/data-health/summary for default embedded cards", () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/DataHealth.tsx"),
      "utf8",
    );
    expect(src).toContain("/api/v1/data-health/summary");
  });

  it("coalesces ResizeObserver callbacks via requestAnimationFrame and disables animation on reduced motion", () => {
    const onResize = vi.fn();
    let scheduled: AnimationFrameCallback | null = null;
    const raf = vi.fn((cb: AnimationFrameCallback) => {
      scheduled = cb;
      return 1;
    });
    const caf = vi.fn();

    const coalescer = createRafResizeCoalescer(onResize, raf, caf);
    coalescer.trigger();
    coalescer.trigger();
    coalescer.trigger();
    expect(raf).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledTimes(0);

    const runScheduled = scheduled as AnimationFrameCallback | null;
    runScheduled?.(16);
    expect(onResize).toHaveBeenCalledTimes(1);

    coalescer.trigger();
    coalescer.cancel();
    expect(caf).toHaveBeenCalledWith(1);

    expect(shouldDisableChartAnimation(true)).toBe(true);
    expect(shouldDisableChartAnimation(false)).toBe(false);
  });

  it("uses @tanstack/react-virtual in QuickEntry and splits Portfolio panels into apps/web/src/features/portfolio/", () => {
    const quickSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/QuickEntry.tsx"),
      "utf8",
    );
    expect(quickSrc).toContain("@tanstack/react-virtual");

    const tradesPanelPath = path.join(
      REPO_ROOT,
      "apps/web/src/features/portfolio/PortfolioTradesPanel.tsx",
    );
    expect(fs.existsSync(tradesPanelPath)).toBe(true);
    const tradesPanelSrc = fs.readFileSync(tradesPanelPath, "utf8");
    expect(tradesPanelSrc).toContain("@tanstack/react-virtual");
  });
});
